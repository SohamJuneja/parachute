//! Migrator against the vendored Blend v2.0.0 wasm, with the real guard,
//! rescue delegate and Parachute account (contracts/guard/tests/common).
//!
//! Scenario: XLM collateral (c 0.75) at $0.30 and USDC debt (l 0.95), 10,000
//! XLM, so HF h means a debt of 2,137.5 / h USDC. The planner below is the one
//! in packages/core/src/migrate.ts, ported to i128: floor 1.01, at most
//! MAX_STEPS steps per call, the last withdrawal of a chunk leaves the wallet
//! at the combined HF.
//!
//! Most tests use mocked auth; `real_auth_*` and `auth_order_*` build the
//! entries a wallet signs (AddressV2, as testnet simulation returns them).

#![allow(clippy::too_many_arguments)]
extern crate std;

#[path = "../../guard/tests/common/mod.rs"]
mod common;

use common::*;
use ed25519_dalek::{Signer, SigningKey};
use guard::{Guard, GuardClient};
use migrator::{MigrateError, Migrator, MigratorClient, Step, FLOOR, MAX_STEPS};
use rescue_delegate::RescueDelegate;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Events as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{Limits, ScVal, WriteXdr},
    Address, BytesN, Env, IntoVal, TryFromVal, Vec,
};

const XLM_PX: i128 = 0_3000000;
const USD_PX: i128 = 1_0000000;
const COLLATERAL: i128 = 10_000 * S7;
/// txMaxContractEventsSizeBytes (CONFIG_SETTING_CONTRACT_EVENTS_V0), read on testnet 2026-12-26.
const EVENTS_CAP: usize = 16_384;
const SC12: i128 = 1_000_000_000_000;

// ---------- planner (packages/core/src/migrate.ts) ----------

#[derive(Clone, Copy, Debug)]
struct Market {
    c: i128,
    l: i128,
    b_rate: i128,
    d_rate: i128,
}

fn mul_floor(a: i128, b: i128, s: i128) -> i128 {
    a * b / s
}
fn mul_ceil(a: i128, b: i128, s: i128) -> i128 {
    (a * b + s - 1) / s
}
fn max_debt(m: &Market, coll: i128, hf: i128) -> i128 {
    let coll_base = mul_floor(mul_floor(coll, XLM_PX, S7), m.c, S7);
    mul_floor(mul_floor(mul_floor(coll_base, S7, hf), m.l, S7), S7, USD_PX)
}
fn min_coll(m: &Market, debt: i128, hf: i128) -> i128 {
    let liab_base = mul_ceil(mul_ceil(debt, USD_PX, S7), S7, m.l);
    let coll_base = mul_ceil(liab_base, hf, S7);
    mul_ceil(mul_ceil(coll_base, S7, m.c), S7, XLM_PX)
}
fn hf(m: &Market, coll: i128, debt: i128) -> i128 {
    let coll_base = mul_floor(mul_floor(coll, XLM_PX, S7), m.c, S7);
    let liab_base = mul_ceil(mul_ceil(debt, USD_PX, S7), S7, m.l);
    mul_floor(coll_base, S7, liab_base)
}
fn shave(v: i128) -> i128 {
    v - v / 1000 - 1
}

#[derive(Clone, Copy, Debug)]
struct Book {
    wc: i128,
    wd: i128,
    ac: i128,
    ad: i128,
}

/// One call: (steps, last_withdraw). None = moves the rest.
fn plan_tx(m: &Market, b: Book, own: i128, floor: i128, max_steps: u32) -> (std::vec::Vec<Step>, Option<i128>) {
    let Book { mut wc, mut wd, mut ac, mut ad } = b;
    let h_end = hf(m, wc + ac, wd + ad);
    wd -= own.min(wd);
    let mut steps = std::vec::Vec::new();
    if wd == 0 {
        return (steps, None);
    }
    let mut x = shave(wc - min_coll(m, wd, floor));
    assert!(x > 0, "wallet under the floor");
    for i in 0..max_steps {
        wc -= x;
        ac += x;
        let mut y = shave(max_debt(m, ac, floor) - ad);
        assert!(y > 0);
        if y >= wd {
            y = wd + wd / 10_000 + 100;
            steps.push(Step { withdraw: x, borrow: y });
            return (steps, None);
        }
        steps.push(Step { withdraw: x, borrow: y });
        ad += y;
        wd -= y;
        x = if i == max_steps - 1 { shave(wc - min_coll(m, wd, h_end)) } else { shave(wc - min_coll(m, wd, floor)) };
    }
    (steps, Some(x))
}

// ---------- world ----------

struct M {
    w: World,
    guard: Address,
    mig: Address,
    wallet: Address,
    key: SigningKey,
    account: Address,
    /// the salt the wallet deployed `account` with
    salt: BytesN<32>,
}

impl M {
    fn env(&self) -> &Env {
        &self.w.env
    }
    fn market(&self) -> Market {
        let p = self.w.pool();
        let rx = p.get_reserve(&self.w.xlm);
        let ru = p.get_reserve(&self.w.usdc);
        Market { c: rx.config.c_factor as i128, l: ru.config.l_factor as i128, b_rate: rx.data.b_rate, d_rate: ru.data.d_rate }
    }
    /// (collateral XLM, debt USDC) in underlying units, as Blend converts them.
    fn loan(&self, who: &Address) -> (i128, i128) {
        let m = self.market();
        let pos = self.w.pool().get_positions(who);
        let b = pos.collateral.get(0).unwrap_or(0);
        let d = pos.liabilities.get(1).unwrap_or(0);
        (b * m.b_rate / SC12, (d * m.d_rate + SC12 - 1) / SC12)
    }
    fn book(&self) -> Book {
        let (wc, wd) = self.loan(&self.wallet);
        let (ac, ad) = self.loan(&self.account);
        Book { wc, wd, ac, ad }
    }
    fn client(&self) -> MigratorClient<'_> {
        MigratorClient::new(self.env(), &self.mig)
    }
    fn health(&self, who: &Address) -> i128 {
        GuardClient::new(self.env(), &self.guard).health(who)
    }
    fn balances(&self, who: &Address) -> (i128, i128) {
        (TokenClient::new(self.env(), &self.w.xlm).balance(who), TokenClient::new(self.env(), &self.w.usdc).balance(who))
    }
    fn migrate(&self, own: i128, steps: &[Step], last: Option<i128>, min_hf: i128) -> Result<migrator::Positions, MigrateError> {
        let env = self.env();
        let mut v = Vec::new(env);
        for s in steps {
            v.push_back(s.clone());
        }
        lift_budget(env);
        match self.client().try_migrate(&self.wallet, &self.account, &self.salt, &self.w.xlm, &own, &v, &last, &min_hf) {
            Ok(Ok(p)) => Ok(p),
            Ok(Err(e)) => panic!("conversion error {e:?}"),
            Err(Ok(e)) => Err(e),
            Err(Err(e)) => panic!("host error {e:?}"),
        }
    }
    /// Contract events of the last call plus its return value, in XDR bytes:
    /// what the network counts against txMaxContractEventsSizeBytes.
    fn last_events_bytes(&self, ret: &migrator::Positions) -> (usize, usize) {
        let env = self.env();
        let all = env.events().all();
        let evs = all.events();
        let bytes: usize = evs.iter().map(|e| e.to_xdr(Limits::none()).unwrap().len()).sum();
        let rv_val: soroban_sdk::Val = ret.clone().into_val(env);
        let rv = ScVal::try_from_val(env, &rv_val).unwrap().to_xdr(Limits::none()).unwrap().len();
        (evs.len(), bytes + rv)
    }
}

/// A plain wallet (a one-key custom account standing in for a G address) with
/// 10,000 XLM supplied and debt borrowed to `hf`; `keep` says whether it still
/// holds the borrowed USDC. Its own Parachute account, the guard and its
/// delegate, and the migrator bound to that guard.
fn setup(hf_open: i128, keep: bool) -> M {
    let w = blend_world();
    let env = w.env.clone();
    env.mock_all_auths();
    let key = SigningKey::from_bytes(&[7u8; 32]);
    let wallet = key_owner(&env, &key);
    let guard = Address::generate(&env);
    let delegate = env.register(RescueDelegate, (guard.clone(), w.pool.clone(), w.usdc.clone()));
    env.register_at(&guard, Guard, (w.pool.clone(), w.usdc.clone(), delegate.clone()));
    let mig = env.register(Migrator, (guard.clone(),));
    // the wallet deploys its account itself (packages/core deployPlan): the address follows from (wallet, salt)
    let salt = BytesN::from_array(&env, &[3u8; 32]);
    let account = env.deployer().with_address(wallet.clone(), salt.clone()).deployed_address();
    env.register_at(&account, account::Account, (wallet.clone(), Some(delegate.clone())));
    let m0 = M { w, guard, mig, wallet, key, account, salt };
    let borrow = max_debt(&m0.market(), COLLATERAL, hf_open) - 1;
    open_position_with(&m0.w, &m0.wallet, &PositionParams { collateral_xlm: COLLATERAL, borrow_usdc: borrow, keep_usdc: if keep { borrow } else { 0 } });
    m0
}

/// Runs the whole move, one call per chunk, and checks every call's invariants.
/// Returns the number of calls.
fn run_all(m: &M, own_first: i128) -> usize {
    let start = m.book();
    let wallet_bal = m.balances(&m.wallet);
    let mig_bal = m.balances(&m.mig);
    for n in 1..=10 {
        let mk = m.market();
        let b = m.book();
        let own = if n == 1 { own_first } else { 0 };
        let (steps, last) = plan_tx(&mk, b, own, FLOOR, MAX_STEPS);
        let combined = hf(&mk, b.wc + b.ac, b.wd + b.ad);
        let min_hf = if last.is_some() { combined * 995 / 1000 } else { 0 };
        let pos = m.migrate(own, &steps, last, min_hf).unwrap_or_else(|e| panic!("call {n}: {e:?}"));
        let (cpu, mem) = assert_fits_mainnet(m.env(), &std::format!("call {n}, {} steps", steps.len()));
        let (nev, bytes) = m.last_events_bytes(&pos);
        println!("[call {n}] {} steps, {nev} events, {bytes} bytes (cap {EVENTS_CAP}), cpu {cpu}, mem {mem}", steps.len());
        assert!(bytes <= EVENTS_CAP, "call {n}: {bytes} event bytes over the cap");
        assert_eq!(m.balances(&m.mig), mig_bal, "call {n}: the migrator's balances changed");
        assert_eq!(m.balances(&m.wallet), wallet_bal, "call {n}: the wallet's balances changed");
        if last.is_none() {
            return n;
        }
        let (hw, ha) = (m.health(&m.wallet), m.health(&m.account));
        println!("[call {n}] chunk end: wallet HF {}, account HF {}", fmt7(hw), fmt7(ha));
        assert!(hw >= FLOOR && ha >= FLOOR);
        assert!((hw - combined).abs() < 0_0050000 && (ha - combined).abs() < 0_0050000, "both loans end near the combined HF");
    }
    panic!("more than 10 calls for {start:?}");
}

fn assert_full_move(m: &M, start: Book) {
    let pos = m.w.pool().get_positions(&m.wallet);
    assert!(pos.liabilities.is_empty(), "wallet still owes");
    assert!(pos.collateral.is_empty(), "wallet still has collateral");
    let (ac, ad) = m.loan(&m.account);
    assert!((start.wc - ac).abs() <= 50, "all collateral is in the account: {ac} of {}", start.wc);
    assert!(ad >= start.wd && ad - start.wd <= start.wd / 5_000 + 1_000, "the account owes the wallet's debt plus the borrow margin");
    assert_eq!(m.balances(&m.mig), (0, 0), "the migrator holds nothing");
}

// ---------- full moves ----------

#[test]
fn full_move_hf_1_2_in_one_call() {
    let m = setup(1_2000000, false);
    let start = m.book();
    assert_eq!(run_all(&m, 0), 1);
    assert_full_move(&m, start);
    let ha = m.health(&m.account);
    println!("account HF {} (wallet started at {})", fmt7(ha), fmt7(hf(&m.market(), start.wc, start.wd)));
    assert!(ha >= 1_1990000);
}

#[test]
fn full_move_hf_1_05_in_four_chunks() {
    let m = setup(1_0500000, false);
    let start = m.book();
    assert_eq!(run_all(&m, 0), 4);
    assert_full_move(&m, start);
    assert!(m.health(&m.account) >= 1_0490000);
}

#[test]
fn one_pass_when_the_wallet_holds_the_debt() {
    let m = setup(1_0500000, true);
    let start = m.book();
    // the margin above the debt comes back to the account as a refund
    StellarAssetClient::new(m.env(), &m.w.usdc).mint(&m.wallet, &(start.wd / 10_000 + 100));
    let own = start.wd + start.wd / 10_000 + 100;
    let (steps, last) = plan_tx(&m.market(), start, own, FLOOR, MAX_STEPS);
    assert!(steps.is_empty() && last.is_none());
    assert_eq!(run_all(&m, own), 1);
    assert_full_move(&m, start);
}

// ---------- refusals, each reverting the whole call ----------

/// What packages/core/src/migrate.ts plans: no call withdraws "all". The
/// closing call names its last withdrawal (the wallet's collateral less a dust
/// margin), so no amount the account authorizes depends on the landing ledger;
/// then the wallet collects the dust itself. This is the path the planner
/// uses on every pool, after "all" failed auth on Blend TestnetV2 where XLM's
/// b_rate moves between simulation and the ledger.
#[test]
fn explicit_close_then_the_wallet_collects_its_dust() {
    let m = setup(1_2000000, false);
    let start = m.book();
    let mk = m.market();
    let (steps, last) = plan_tx(&mk, start, 0, FLOOR, MAX_STEPS);
    assert!(last.is_none(), "HF 1.2 closes in one call");
    let moved: i128 = steps.iter().map(|s| s.withdraw).sum();
    let rest = start.wc - moved;
    let dust = start.wc / 1_000_000 + 100;
    // time passes between planning and the call: interest accrues on both reserves
    m.env().ledger().with_mut(|l| {
        l.timestamp += 60;
        l.sequence_number += 12;
    });
    let mig_bal = m.balances(&m.mig);
    m.migrate(0, &steps, Some(rest - dust), 0).unwrap();
    let pos = m.w.pool().get_positions(&m.wallet);
    assert!(pos.liabilities.is_empty(), "the closing call repays all the wallet's debt");
    let (wc, _) = m.loan(&m.wallet);
    assert!(wc > 0 && wc <= dust + 50, "only dust is left in the wallet: {wc}");
    assert!(m.health(&m.account) >= 1_1990000);
    // the wallet withdraws its dust to itself: its own authorization, fixed arguments
    m.w.pool().submit(&m.wallet, &m.wallet, &m.wallet, &req(m.env(), WITHDRAW_COLLATERAL, &m.w.xlm, i64::MAX as i128));
    let pos = m.w.pool().get_positions(&m.wallet);
    assert!(pos.liabilities.is_empty() && pos.collateral.is_empty(), "the wallet ends with no debt and no collateral");
    let (ac, ad) = m.loan(&m.account);
    assert!(ac >= start.wc - dust - 50 && ac <= start.wc + 1_0000000, "the account holds all but the dust: {ac} of {}", start.wc);
    assert!(ad >= start.wd);
    assert_eq!(m.balances(&m.mig), mig_bal, "the migrator holds nothing");
}

fn assert_unchanged(m: &M, before: Book) {
    let now = m.book();
    assert_eq!((now.wc, now.wd, now.ac, now.ad), (before.wc, before.wd, before.ac, before.ad), "state changed after a refused call");
    assert_eq!(m.balances(&m.mig), (0, 0));
}

fn plan_vec(m: &M, b: Book) -> (Vec<Step>, Option<i128>) {
    let (steps, last) = plan_tx(&m.market(), b, 0, FLOOR, MAX_STEPS);
    let mut v = Vec::new(m.env());
    for s in &steps {
        v.push_back(s.clone());
    }
    (v, last)
}

/// A contract at the address the wallet deployed with this salt, but owned by
/// someone else (the wallet deployed it for them): the owner check refuses it.
#[test]
fn wrong_owner_is_refused() {
    let m = setup(1_2000000, false);
    let stranger = key_owner(m.env(), &SigningKey::from_bytes(&[9u8; 32]));
    let salt = BytesN::from_array(m.env(), &[4u8; 32]);
    let theirs = m.env().deployer().with_address(m.wallet.clone(), salt.clone()).deployed_address();
    m.env().register_at(&theirs, account::Account, (stranger, None::<Address>));
    let before = m.book();
    let (v, last) = plan_vec(&m, before);
    let r = m.client().try_migrate(&m.wallet, &theirs, &salt, &m.w.xlm, &0, &v, &last, &0);
    assert_eq!(r, Err(Ok(MigrateError::NotOwner)));
    assert_unchanged(&m, before);
}

/// A look-alike account: any contract can answer owner() with the wallet and
/// approve everything in __check_auth, then let its maker withdraw the moved
/// collateral. The migrator only moves into the contract the wallet itself
/// deployed with the given salt, and refuses before calling the look-alike.
#[contract]
pub struct LookAlike;
#[contractimpl]
impl LookAlike {
    pub fn __constructor(e: Env, owner: Address) {
        e.storage().instance().set(&0u32, &owner);
    }
    pub fn owner(e: Env) -> Address {
        e.storage().instance().get(&0u32).unwrap()
    }
}

#[test]
fn a_look_alike_account_is_refused() {
    let m = setup(1_2000000, false);
    let fake = m.env().register(LookAlike, (m.wallet.clone(),));
    assert_eq!(LookAlikeClient::new(m.env(), &fake).owner(), m.wallet, "the look-alike names the wallet as its owner");
    let before = m.book();
    let (v, last) = plan_vec(&m, before);
    // with the wallet's real salt
    let r = m.client().try_migrate(&m.wallet, &fake, &m.salt, &m.w.xlm, &0, &v, &last, &0);
    assert_eq!(r, Err(Ok(MigrateError::NotWalletsAccount)));
    // and the real account named with a salt it was not deployed with
    let other = BytesN::from_array(m.env(), &[5u8; 32]);
    let r = m.client().try_migrate(&m.wallet, &m.account, &other, &m.w.xlm, &0, &v, &last, &0);
    assert_eq!(r, Err(Ok(MigrateError::NotWalletsAccount)));
    assert_unchanged(&m, before);
}

#[test]
fn bad_inputs_are_refused() {
    let m = setup(1_2000000, false);
    let before = m.book();
    let (steps, _) = plan_tx(&m.market(), before, 0, FLOOR, MAX_STEPS);
    assert_eq!(m.migrate(-1, &steps, None, 0), Err(MigrateError::BadAmount));
    assert_eq!(m.migrate(0, &[Step { withdraw: 0, borrow: 1 }], None, 0), Err(MigrateError::BadAmount));
    assert_eq!(m.migrate(0, &steps, Some(0), 0), Err(MigrateError::BadAmount));
    let nine = std::vec![Step { withdraw: S7, borrow: S7 }; (MAX_STEPS + 1) as usize];
    assert_eq!(m.migrate(0, &nine, None, 0), Err(MigrateError::TooManySteps));
    assert_unchanged(&m, before);
}

#[test]
fn a_chunk_leaving_the_wallet_under_the_floor_reverts_whole() {
    let m = setup(1_0500000, false);
    let mk = m.market();
    let before = m.book();
    // two steps at the floor, then a last withdrawal that leaves the wallet at
    // HF 1.005: Blend accepts it (over 1.0000100), the migrator must not
    let (steps, _) = plan_tx(&mk, before, 0, FLOOR, 2);
    let mut b = before;
    for s in &steps {
        b.wc -= s.withdraw;
        b.wd -= s.borrow;
    }
    let last = shave(b.wc - min_coll(&mk, b.wd, 1_0050000));
    assert_eq!(m.migrate(0, &steps, Some(last), 0), Err(MigrateError::EndHfTooLow));
    assert_unchanged(&m, before);
}

#[test]
fn a_chunk_leaving_the_account_under_the_floor_reverts_whole() {
    let m = setup(1_0500000, false);
    let before = m.book();
    // one step planned at HF 1.002 leaves the account near 1.002; a 1-stroop
    // last withdrawal does not lift it to the floor
    let (steps, _) = plan_tx(&m.market(), before, 0, 1_0020000, 1);
    assert_eq!(m.migrate(0, &steps, Some(1), 0), Err(MigrateError::EndHfTooLow));
    assert_unchanged(&m, before);
    // and a min_hf above what the chunk reaches is refused the same way
    let (steps, last) = plan_tx(&m.market(), before, 0, FLOOR, MAX_STEPS);
    assert_eq!(m.migrate(0, &steps, last, 1_0600000), Err(MigrateError::EndHfTooLow));
    assert_unchanged(&m, before);
}

#[test]
fn a_step_blend_refuses_reverts_whole() {
    let m = setup(1_0500000, false);
    let before = m.book();
    let (mut steps, last) = plan_tx(&m.market(), before, 0, FLOOR, 3);
    steps[1].borrow *= 3; // the account's second borrow would put it under HF 1.0
    let env = m.env();
    let mut v = Vec::new(env);
    for s in &steps {
        v.push_back(s.clone());
    }
    lift_budget(env);
    let (r, events) = expect_fail(env, "step over Blend's floor", || m.client().try_migrate(&m.wallet, &m.account, &m.salt, &m.w.xlm, &0, &v, &last, &0));
    assert!(r.is_err());
    assert_code(&events, 1205, "Blend InvalidHf"); // pool/src/errors.rs InvalidHf = 1205
    assert_unchanged(&m, before);
}

// ---------- funds ----------

#[test]
fn the_migrator_never_keeps_or_takes_funds() {
    let m = setup(1_2000000, false);
    let start = m.book();
    // a donation does not block a move, and the move neither uses nor moves it
    StellarAssetClient::new(m.env(), &m.w.xlm).mint(&m.mig, &(5 * S7));
    StellarAssetClient::new(m.env(), &m.w.usdc).mint(&m.mig, &(5 * S7));
    let (steps, last) = plan_tx(&m.market(), start, 0, FLOOR, MAX_STEPS);
    m.migrate(0, &steps, last, 0).unwrap();
    // the last event of the call is the migrate event (events().all() covers the last invocation only)
    let all = m.env().events().all();
    let body = std::format!("{:?}", all.events().last().unwrap().body);
    assert!(body.contains("migrate"), "last event is the migrate event: {body}");
    assert_eq!(m.balances(&m.mig), (5 * S7, 5 * S7));
    let pos = m.w.pool().get_positions(&m.wallet);
    assert!(pos.liabilities.is_empty() && pos.collateral.is_empty());
}

// ---------- events cap ----------

#[test]
fn steps_per_call_stay_under_the_events_cap() {
    let m = setup(1_0500000, false);
    let mk = m.market();
    let b = m.book();
    let (s2, l2) = plan_tx(&mk, b, 0, FLOOR, 2);
    let combined = hf(&mk, b.wc, b.wd);
    let p2 = m.migrate(0, &s2, l2, combined * 995 / 1000).unwrap();
    let (_, two) = m.last_events_bytes(&p2);
    let b = m.book();
    let (s8, l8) = plan_tx(&mk, b, 0, FLOOR, MAX_STEPS);
    assert_eq!(s8.len(), MAX_STEPS as usize);
    let p8 = m.migrate(0, &s8, l8, combined * 995 / 1000).unwrap();
    let (n8, eight) = m.last_events_bytes(&p8);
    let per_step = (eight - two) / 6;
    let fixed = eight - per_step * 8;
    println!("events: 2 steps {two} bytes, 8 steps {eight} bytes ({n8} events); {per_step} per step, {fixed} fixed");
    assert!(eight <= EVENTS_CAP, "8 steps: {eight} bytes");
    assert!(fixed + per_step * 10 > EVENTS_CAP, "10 steps would fit, so MAX_STEPS is too low");
}

// ---------- auth with real entries ----------

#[contract]
pub struct Order;
#[contractimpl]
impl Order {
    pub fn account_first(_e: Env, wallet: Address, account: Address) {
        account.require_auth();
        wallet.require_auth();
    }
    pub fn wallet_first(_e: Env, wallet: Address, account: Address) {
        wallet.require_auth();
        account.require_auth();
    }
}

fn signed(m: &M, addr: &Address, root: soroban_sdk::xdr::SorobanAuthorizedInvocation) -> soroban_sdk::xdr::SorobanAuthorizationEntry {
    let env = m.env();
    let (nonce, exp) = (m.w.next_nonce(), env.ledger().sequence() + 100);
    let sig = m.key.sign(&v2_payload(env, addr, nonce, exp, &root)).to_bytes();
    v2_entry(addr, nonce, exp, sc(env, BytesN::from_array(env, &sig)), root)
}

/// The rule the migrator's auth order rests on: once the wallet's entry is
/// active, the owner's `__check_auth` entry cannot match as a new root
/// (soroban-env-host 30.0.1 src/auth.rs:1267-1283).
#[test]
fn auth_order_account_first_passes_wallet_first_fails() {
    let m = setup(1_2000000, false);
    let env = m.env();
    let order = env.register(Order, ());
    for (fname, ok) in [("account_first", true), ("wallet_first", false)] {
        let args = std::vec![sc(env, m.wallet.clone()), sc(env, m.account.clone())];
        let root = invocation(env, &order, fname, args, std::vec![]);
        let mut entries = owner_entries(&m.w, &m.account, &m.key, root.clone());
        entries.push(signed(&m, &m.wallet, root));
        env.set_auths(&entries);
        let r = env.try_invoke_contract::<(), soroban_sdk::Error>(&order, &soroban_sdk::Symbol::new(env, fname), vec![env, m.wallet.into_val(env), m.account.into_val(env)]);
        println!("[{fname}] {r:?}");
        if ok {
            assert!(r.is_ok(), "{fname} should pass");
        } else {
            let lines = diag_lines(env);
            assert!(r.is_err(), "{fname} should fail");
            assert!(lines.iter().any(|l| l.contains("Error(Auth, InvalidAction)")), "{fname}: expected Error(Auth, InvalidAction)");
        }
    }
}

/// A real one-pass move with the entries a wallet signs: the account's entry
/// (Void signature), the owner's `__check_auth` entry and the wallet's own
/// entry for `migrate`. No mocked auth.
#[test]
fn real_auth_one_pass_move() {
    let m = setup(1_0500000, true);
    let env = m.env();
    let start = m.book();
    StellarAssetClient::new(env, &m.w.usdc).mint(&m.wallet, &(start.wd / 10_000 + 100));
    let own = start.wd + start.wd / 10_000 + 100;
    // what the wallet's whole collateral withdraws as (Blend: to_asset_from_b_token, floor)
    let got = start.wc;
    let steps: Vec<Step> = Vec::new(env);
    let none: Option<i128> = None;
    let margs = std::vec![
        sc(env, m.wallet.clone()),
        sc(env, m.account.clone()),
        sc(env, m.salt.clone()),
        sc(env, m.w.xlm.clone()),
        sc(env, own),
        sc(env, steps.clone()),
        sc(env, none),
        sc(env, 0i128),
    ];
    let first = vec![
        env,
        pool::Request { request_type: REPAY, address: m.w.usdc.clone(), amount: own },
        pool::Request { request_type: WITHDRAW_COLLATERAL, address: m.w.xlm.clone(), amount: i64::MAX as i128 },
    ];
    let last = vec![
        env,
        pool::Request { request_type: SUPPLY_COLLATERAL, address: m.w.xlm.clone(), amount: got },
        pool::Request { request_type: BORROW, address: m.w.usdc.clone(), amount: own },
    ];
    let wallet_root = invocation(
        env,
        &m.mig,
        "migrate",
        margs.clone(),
        std::vec![submit_invocation(&m.w, &m.wallet, &m.wallet, &m.account, &first, Some((&m.w.usdc, own)))],
    );
    let account_root = invocation(
        env,
        &m.mig,
        "migrate",
        margs,
        std::vec![submit_invocation(&m.w, &m.account, &m.account, &m.wallet, &last, Some((&m.w.xlm, got)))],
    );
    let mut entries = owner_entries(&m.w, &m.account, &m.key, account_root);
    entries.push(signed(&m, &m.wallet, wallet_root));
    env.set_auths(&entries);
    lift_budget(env);
    let r = m.client().try_migrate(&m.wallet, &m.account, &m.salt, &m.w.xlm, &own, &steps, &none, &0);
    assert!(matches!(r, Ok(Ok(_))), "real-auth migrate: {r:?}");
    assert_full_move(&m, start);
    // the same entries cannot be replayed: the account's nonce is spent
    let r2 = m.client().try_migrate(&m.wallet, &m.account, &m.salt, &m.w.xlm, &own, &steps, &none, &0);
    assert!(r2.is_err());
}
