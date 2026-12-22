//! Auth spike: conditional rescue through delegated account auth (Protocol 27
//! `delegate_auth`), against the vendored Blend v2.0.0 pool under SDK 30.
//!
//! Setup (deploying Blend, opening the user's position, registering with the
//! guard) runs under `mock_all_auths`. Every path under test runs in enforcing
//! mode with explicit `SorobanAuthorizationEntry`s built like
//! stellar/soroban-examples modular_account/src/test.rs:79-106.
//! Real error codes are read from diagnostic events (same technique as
//! modular_account/src/test.rs:154-164), because a failed `__check_auth`
//! surfaces to the caller only as `Error(Context, InvalidAction)`.

#![cfg(test)]

use ed25519_dalek::{Signer, SigningKey};
use guard::{Guard, GuardClient, GuardError};
use rescue_delegate::{RescueDelegate, RescueDelegateClient};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl,
    crypto::Hash,
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs, Limits,
        ScVal, SorobanAddressCredentials, SorobanAddressCredentialsWithDelegates,
        SorobanAuthorizationEntry, SorobanAuthorizedFunction, SorobanAuthorizedInvocation,
        SorobanCredentials, SorobanDelegateSignature, StringM, VecM, WriteXdr,
    },
    Address, Bytes, BytesN, Env, IntoVal, String, Symbol, TryFromVal, Val, Vec,
};
use std::cell::Cell;

mod pool {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/pool_v2.0.0.wasm");
}
mod backstop {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/backstop_v2.0.0.wasm");
}
mod pool_factory {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/pool-factory_v2.0.0.wasm");
}

// ---------- mocks: the crates deployed to testnet (contracts/mocks/*) ----------

use demo_oracle::{DemoOracle, DemoOracleClient};
// No test here takes the oracle lock, so set_price is public and its caller argument is unused.
use mock_comet::{MockComet, MockCometClient};

/// An account contract that approves anything. Used as a keeper-controlled
/// spender (test 6) and as an unregistered delegate (test 8).
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum OpenErr {
    Never = 1,
}
#[contract]
pub struct OpenAccount;
#[contractimpl]
impl CustomAccountInterface for OpenAccount {
    type Signature = ();
    type Error = OpenErr;
    fn __check_auth(_e: Env, _p: Hash<32>, _s: (), _c: Vec<Context>) -> Result<(), OpenErr> {
        Ok(())
    }
}

/// DESIGN A2: guard and rescue delegate merged into one contract. Minimal on
/// purpose: it only has to show whether the host will call `__check_auth` on a
/// contract that is already on the call stack.
mod merged {
    use super::pool;
    use soroban_sdk::{
        auth::{Context, CustomAccountInterface},
        contract, contracterror, contractimpl, contracttype,
        crypto::Hash,
        vec, Address, Env, Vec,
    };
    #[contracttype]
    enum K {
        Pool,
        Asset,
        Arm(Address),
    }
    #[contracterror]
    #[derive(Copy, Clone, Debug, Eq, PartialEq)]
    #[repr(u32)]
    pub enum MergedErr {
        NotArmed = 401,
    }
    #[contract]
    pub struct MergedGuard;
    #[contractimpl]
    impl MergedGuard {
        pub fn __constructor(e: Env, pool: Address, asset: Address) {
            e.storage().instance().set(&K::Pool, &pool);
            e.storage().instance().set(&K::Asset, &asset);
        }
        pub fn rescue(e: Env, account: Address, amount: i128) {
            e.storage().instance().set(&K::Arm(account.clone()), &amount);
            let p: Address = e.storage().instance().get(&K::Pool).unwrap();
            let a: Address = e.storage().instance().get(&K::Asset).unwrap();
            pool::Client::new(&e, &p).submit(
                &account,
                &account,
                &account,
                &vec![&e, pool::Request { request_type: 5, address: a, amount }],
            );
        }
    }
    #[contractimpl]
    impl CustomAccountInterface for MergedGuard {
        type Signature = ();
        type Error = MergedErr;
        fn __check_auth(e: Env, _p: Hash<32>, _s: (), _c: Vec<Context>) -> Result<(), MergedErr> {
            // Any arm at all is enough for this probe.
            if e.storage().instance().has(&K::Pool) {
                Ok(())
            } else {
                Err(MergedErr::NotArmed)
            }
        }
    }
}

// ---------- world ----------

const S7: i128 = 1_0000000;
const DAY: u64 = 24 * 60 * 60;
const SUPPLY_COLLATERAL: u32 = 2;
const WITHDRAW_COLLATERAL: u32 = 3;
const BORROW: u32 = 4;
const REPAY: u32 = 5;

struct World {
    env: Env,
    pool: Address,
    oracle: Address,
    xlm: Address,
    usdc: Address,
    nonce: Cell<i64>,
}

impl World {
    fn pool(&self) -> pool::Client<'_> {
        pool::Client::new(&self.env, &self.pool)
    }
    fn set_xlm(&self, price: i128) {
        DemoOracleClient::new(&self.env, &self.oracle).set_price(&self.oracle, &self.xlm, &price);
    }
    /// demo_oracle stamps a price when it is set, and the pool rejects prices
    /// older than 24h (pool/src/pool/pool.rs:126-128): re-stamp after time jumps.
    fn restamp_prices(&self, xlm_price: i128) {
        let oc = DemoOracleClient::new(&self.env, &self.oracle);
        oc.set_price(&oc.address, &self.xlm, &xlm_price);
        oc.set_price(&oc.address, &self.usdc, &1_0000000);
    }
    fn usdc_balance(&self, a: &Address) -> i128 {
        TokenClient::new(&self.env, &self.usdc).balance(a)
    }
    fn next_nonce(&self) -> i64 {
        let n = self.nonce.get() + 1;
        self.nonce.set(n);
        n
    }
}

/// The spike's pool: XLM (c 0.75, l 0 = not borrowable) and USDC (c 0.90, l 0.95),
/// backstop threshold met, status 0, 10,000 USDC of lender liquidity.
fn blend_world() -> World {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| {
        l.timestamp = 1_750_000_000;
        l.sequence_number = 1_000;
    });
    let admin = Address::generate(&env);
    let blnd = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();

    let comet_id = env.register(MockComet, ());
    let comet = MockCometClient::new(&env, &comet_id);
    comet.set_pool(&(100_000 * S7), &blnd, &(2_000_000 * S7), &usdc, &(50_000 * S7));
    let oracle = env.register(DemoOracle, (Address::generate(&env),));
    let oc = DemoOracleClient::new(&env, &oracle);
    oc.set_price(&oc.address, &xlm, &0_3000000);
    oc.set_price(&oc.address, &usdc, &1_0000000);

    let factory_id = Address::generate(&env);
    let backstop_id = env.register(
        backstop::WASM,
        (comet_id.clone(), Address::generate(&env), blnd.clone(), usdc.clone(), factory_id.clone(), Vec::<(Address, i128)>::new(&env)),
    );
    let pool_hash = env.deployer().upload_contract_wasm(pool::WASM);
    env.register_at(
        &factory_id,
        pool_factory::WASM,
        (pool_factory::PoolInitMeta { backstop: backstop_id.clone(), blnd_id: blnd.clone(), pool_hash },),
    );
    let pool_id = pool_factory::Client::new(&env, &factory_id).deploy(
        &admin,
        &String::from_str(&env, "spike"),
        &BytesN::from_array(&env, &[7u8; 32]),
        &oracle,
        &0_1000000,
        &4,
        &1_0000000,
    );
    let p = pool::Client::new(&env, &pool_id);
    let cfg = |index, c_factor, l_factor, util| pool::ReserveConfig {
        index,
        decimals: 7,
        c_factor,
        l_factor,
        util,
        max_util: 0_9500000,
        r_base: 0_0100000,
        r_one: 0_0500000,
        r_two: 0_5000000,
        r_three: 1_5000000,
        reactivity: 0_0000020,
        supply_cap: 1_000_000_000_000_000_000,
        enabled: true,
    };
    p.queue_set_reserve(&xlm, &cfg(0, 0_7500000, 0, 0_5000000));
    p.set_reserve(&xlm);
    p.queue_set_reserve(&usdc, &cfg(1, 0_9000000, 0_9500000, 0_8500000));
    p.set_reserve(&usdc);

    let depositor = Address::generate(&env);
    comet.mint(&depositor, &(20_000 * S7));
    backstop::Client::new(&env, &backstop_id).deposit(&depositor, &pool_id, &(20_000 * S7));
    p.set_status(&0);

    let lender = Address::generate(&env);
    StellarAssetClient::new(&env, &usdc).mint(&lender, &(10_000 * S7));
    p.submit(&lender, &lender, &lender, &req(&env, 0, &usdc, 10_000 * S7));

    World { env, pool: pool_id, oracle, xlm, usdc, nonce: Cell::new(0) }
}

/// Scenario position (setup, mocked auth): 10,000 XLM collateral, 1,710 USDC
/// borrowed, 400 USDC kept in the account, 1,000 spare XLM for test 9.
fn open_position(w: &World, account: &Address) {
    let env = &w.env;
    env.mock_all_auths();
    StellarAssetClient::new(env, &w.xlm).mint(account, &(11_000 * S7));
    w.pool().submit(account, account, account, &req(env, SUPPLY_COLLATERAL, &w.xlm, 10_000 * S7));
    w.pool().submit(account, account, account, &req(env, BORROW, &w.usdc, 1_710 * S7));
    TokenClient::new(env, &w.usdc).transfer(account, &Address::generate(env), &(1_310 * S7));
    assert_eq!(w.usdc_balance(account), 400 * S7);
}

fn req(env: &Env, request_type: u32, address: &Address, amount: i128) -> Vec<pool::Request> {
    vec![env, pool::Request { request_type, address: address.clone(), amount }]
}

// ---------- auth entry construction ----------

fn sc<T: IntoVal<Env, Val>>(env: &Env, v: T) -> ScVal {
    ScVal::try_from_val(env, &v.into_val(env)).unwrap()
}

fn invocation(env: &Env, contract: &Address, fname: &str, args: std::vec::Vec<ScVal>, subs: std::vec::Vec<SorobanAuthorizedInvocation>) -> SorobanAuthorizedInvocation {
    let _ = env;
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract.clone().try_into().unwrap(),
            function_name: StringM::try_from(fname).unwrap().into(),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: subs.try_into().unwrap(),
    }
}

/// Root `pool.submit(from, spender, to, requests)`, optionally with the token
/// sub-invocation `token.transfer(spender, pool, amount)` that Blend makes for
/// Supply/SupplyCollateral/Repay (pool/src/pool/submit.rs:237-239).
fn submit_invocation(
    w: &World,
    from: &Address,
    spender: &Address,
    to: &Address,
    requests: &Vec<pool::Request>,
    transfer: Option<(&Address, i128)>,
) -> SorobanAuthorizedInvocation {
    let env = &w.env;
    let subs = match transfer {
        Some((token, amount)) => std::vec![invocation(
            env,
            token,
            "transfer",
            std::vec![sc(env, spender.clone()), sc(env, w.pool.clone()), sc(env, amount)],
            std::vec![],
        )],
        None => std::vec![],
    };
    invocation(
        env,
        &w.pool,
        "submit",
        std::vec![sc(env, from.clone()), sc(env, spender.clone()), sc(env, to.clone()), sc(env, requests.clone())],
        subs,
    )
}

/// Keeper-built entry: account credentials with no signature of its own and the
/// given delegates attached (modular_account/src/test.rs:79-106).
fn delegated_entry(w: &World, account: &Address, delegates: &[&Address], root: SorobanAuthorizationEntryRoot) -> SorobanAuthorizationEntry {
    let mut ds: std::vec::Vec<SorobanDelegateSignature> = delegates
        .iter()
        .map(|d| SorobanDelegateSignature {
            address: (*d).clone().try_into().unwrap(),
            signature: ScVal::Void,
            nested_delegates: VecM::default(),
        })
        .collect();
    ds.sort_by(|a, b| a.address.cmp(&b.address)); // must be sorted, no duplicates
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressWithDelegates(SorobanAddressCredentialsWithDelegates {
            address_credentials: SorobanAddressCredentials {
                address: account.clone().try_into().unwrap(),
                nonce: w.next_nonce(),
                signature_expiration_ledger: w.env.ledger().sequence() + 100,
                signature: ScVal::Void,
            },
            delegates: ds.try_into().unwrap(),
        }),
        root_invocation: root,
    }
}
type SorobanAuthorizationEntryRoot = SorobanAuthorizedInvocation;

/// Plain address credentials with a Void signature (for OpenAccount).
fn open_entry(w: &World, addr: &Address, root: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: addr.clone().try_into().unwrap(),
            nonce: w.next_nonce(),
            signature_expiration_ledger: w.env.ledger().sequence() + 100,
            signature: ScVal::Void,
        }),
        root_invocation: root,
    }
}

/// Owner-signed entry: ed25519 over sha256(HashIdPreimage::SorobanAuthorization).
fn owner_entry(w: &World, account: &Address, key: &SigningKey, root: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
    let env = &w.env;
    let nonce = w.next_nonce();
    let exp = env.ledger().sequence() + 100;
    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: env.ledger().network_id().to_array().into(),
        nonce,
        signature_expiration_ledger: exp,
        invocation: root.clone(),
    });
    let bytes = preimage.to_xdr(Limits::none()).unwrap();
    let payload = env.crypto().sha256(&Bytes::from_slice(env, &bytes)).to_array();
    let sig = key.sign(&payload).to_bytes();
    let sig_val = sc(env, BytesN::from_array(env, &sig));
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: account.clone().try_into().unwrap(),
            nonce,
            signature_expiration_ledger: exp,
            signature: sig_val,
        }),
        root_invocation: root,
    }
}

// ---------- diagnostics ----------

fn diag_lines(env: &Env) -> std::vec::Vec<std::string::String> {
    env.host().get_diagnostic_events().unwrap().0.iter().map(|e| std::format!("{e}")).collect()
}

/// Runs `f`, which must fail, and returns its diagnostic events. The testutils
/// host resets the diagnostic buffer at each top-level invocation (observed:
/// the count drops between calls), so what is left afterwards is this call's.
fn expect_fail<R: std::fmt::Debug>(env: &Env, label: &str, f: impl FnOnce() -> R) -> (R, std::vec::Vec<std::string::String>) {
    let r = f();
    println!("[{label}] caller sees: {r:?}");
    (r, diag_lines(env))
}

fn assert_code(events: &[std::string::String], code: u32, label: &str) {
    let needle = std::format!("Error(Contract, #{code})");
    let hit = events.iter().find(|e| e.contains(&needle));
    match hit {
        Some(e) => println!("[{label}] diagnostic: {}", first_line(e)),
        None => {
            for e in events {
                println!("  event: {}", first_line(e));
            }
            panic!("[{label}] expected {needle} in diagnostic events");
        }
    }
}

fn first_line(s: &str) -> &str {
    let s = s.lines().next().unwrap_or("");
    if s.len() > 300 { &s[..300] } else { s }
}

fn fmt7(v: i128) -> std::string::String {
    let sign = if v < 0 { "-" } else { "" };
    std::format!("{}{}.{:07}", sign, (v / S7).abs(), (v % S7).abs())
}

// ---------- rescue rig ----------

const TRIGGER: i128 = 1_0500000;
const TARGET: i128 = 1_1500000;
const CAP: i128 = 500 * S7;

struct Rig {
    guard: Address,
    delegate: Address,
    account: Address,
    owner_key: SigningKey,
}

/// Guard, delegate and account for the scenario position, then enforcing mode.
fn rig(w: &World) -> Rig {
    let env = &w.env;
    let owner_key = SigningKey::from_bytes(&[42u8; 32]);
    let owner_pk = BytesN::from_array(env, &owner_key.verifying_key().to_bytes());
    // Guard and delegate reference each other: reserve the guard address first.
    let guard = Address::generate(env);
    let delegate = env.register(RescueDelegate, (guard.clone(), w.pool.clone(), w.usdc.clone()));
    env.register_at(&guard, Guard, (w.pool.clone(), w.oracle.clone(), w.usdc.clone(), delegate.clone()));
    let account = env.register(account::Account, (owner_pk, Some(delegate.clone())));
    open_position(w, &account);
    GuardClient::new(env, &guard).register(&account, &TRIGGER, &TARGET, &CAP);
    env.ledger().with_mut(|l| l.timestamp += 30 * DAY); // 30 days of interest, as in blend_spike
    w.restamp_prices(0_3000000);
    env.set_auths(&[]); // enforcing mode from here on
    Rig { guard, delegate, account, owner_key }
}

/// `usdc.transfer(account, keeper, fee)`: the guard's fee payment.
fn fee_invocation(w: &World, account: &Address, keeper: &Address, fee: i128) -> SorobanAuthorizedInvocation {
    let env = &w.env;
    invocation(env, &w.usdc, "transfer", std::vec![sc(env, account.clone()), sc(env, keeper.clone()), sc(env, fee)], std::vec![])
}

/// Everything a keeper attaches for `guard.rescue(account, keeper, amount, fee)`:
/// two entries for the account, both delegated to the rescue delegate
/// (one when fee == 0).
fn rescue_entries(w: &World, r: &Rig, keeper: &Address, amount: i128, fee: i128) -> std::vec::Vec<SorobanAuthorizationEntry> {
    let reqs = req(&w.env, REPAY, &w.usdc, amount);
    let a = &r.account;
    let mut v = std::vec![delegated_entry(w, a, &[&r.delegate], submit_invocation(w, a, a, a, &reqs, Some((&w.usdc, amount))))];
    if fee > 0 {
        v.push(delegated_entry(w, a, &[&r.delegate], fee_invocation(w, a, keeper, fee)));
    }
    v
}

// ---------- DESIGN A, hardened ----------

#[test]
fn design_a_keeper_amount_fee_and_attacks() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let (account, delegate_id, guard_id) = (r.account.clone(), r.delegate.clone(), r.guard.clone());
    let guard = GuardClient::new(env, &guard_id);
    let delegate = RescueDelegateClient::new(env, &delegate_id);
    let usdc = TokenClient::new(env, &w.usdc);
    let keeper = Address::generate(env);
    let keeper_spender = env.register(OpenAccount, ());
    let stranger_delegate = env.register(OpenAccount, ());

    // 1. Healthy at $0.30: refused by the guard.
    assert_eq!(guard.try_rescue(&account, &keeper, &(100 * S7), &0).err(), Some(Ok(GuardError::HfAboveTrigger)));
    println!("[1 healthy] rescue -> HfAboveTrigger (302)");

    w.set_xlm(0_2450000);
    let q = guard.quote(&account);
    print_quote("quote at $0.245", &q);
    assert_eq!(q.hf, 1_0191530);
    assert_eq!(q.fee_bps, 132);
    assert_eq!(q.amount, q.needed_amount);
    assert_eq!(q.max_fee, q.amount * 132 / 10_000);
    assert_eq!(q.suggested_fee, q.max_fee * 90 / 100);

    // Bounds, all refused before anything is armed.
    let bound = q.needed_amount * (10_000 + guard::NEEDED_SLACK_BPS) / 10_000;
    let cases: [(&str, i128, i128, GuardError); 7] = [
        ("N3 amount 0", 0, 0, GuardError::NonPositiveAmount),
        ("amount -1", -1, 0, GuardError::NonPositiveAmount),
        ("N2 needed*1.01 + 1 stroop", bound + 1, 0, GuardError::AboveNeeded),
        ("above cap", CAP + 1, 0, GuardError::AboveCap),
        ("negative fee", q.amount, -1, GuardError::NegativeFee),
        ("fee over bound (max_fee + 1)", q.amount, q.max_fee + 1, GuardError::FeeAboveBound),
        ("amount + fee > balance", 399 * S7, 5 * S7, GuardError::InsufficientBalance),
    ];
    for (label, amount, fee, want) in cases {
        let got = guard.try_rescue(&account, &keeper, &amount, &fee);
        println!("[{label}] amount={} fee={} -> {:?} ({})", fmt7(amount), fmt7(fee), got, want as u32);
        assert_eq!(got.err(), Some(Ok(want)));
    }
    assert!(delegate.get_arm(&account).is_none());

    // 3. Keeper calls pool.submit directly with delegate credentials, no arm.
    let reqs = req(env, REPAY, &w.usdc, q.amount);
    let root = submit_invocation(&w, &account, &account, &account, &reqs, Some((&w.usdc, q.amount)));
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (res, ev) = expect_fail(env, "3 no arm", || w.pool().try_submit(&account, &account, &account, &reqs));
    assert!(res.is_err());
    assert_code(&ev, 201, "3 no arm");

    // 8. Unregistered delegate attached.
    let root = submit_invocation(&w, &account, &account, &account, &reqs, Some((&w.usdc, q.amount)));
    env.set_auths(&[delegated_entry(&w, &account, &[&stranger_delegate], root)]);
    let (res, ev) = expect_fail(env, "8 unknown delegate", || w.pool().try_submit(&account, &account, &account, &reqs));
    assert!(res.is_err());
    assert_code(&ev, 102, "8 unknown delegate");

    // 2. Rescue with the keeper's amount; keeper attaches two entries.
    let fee = q.suggested_fee;
    env.set_auths(&rescue_entries(&w, &r, &keeper, q.amount, fee));
    let acct_before = w.usdc_balance(&account);
    let report = guard.rescue(&account, &keeper, &q.amount, &fee);
    let auths = env.auths();
    let expected = std::vec![
        (
            account.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    w.pool.clone(),
                    Symbol::new(env, "submit"),
                    (account.clone(), account.clone(), account.clone(), reqs.clone()).into_val(env),
                )),
                sub_invocations: std::vec![AuthorizedInvocation {
                    function: AuthorizedFunction::Contract((
                        w.usdc.clone(),
                        Symbol::new(env, "transfer"),
                        (account.clone(), w.pool.clone(), q.amount).into_val(env),
                    )),
                    sub_invocations: std::vec![],
                }],
            },
        ),
        (
            account.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    w.usdc.clone(),
                    Symbol::new(env, "transfer"),
                    (account.clone(), keeper.clone(), fee).into_val(env),
                )),
                sub_invocations: std::vec![],
            },
        ),
    ];
    assert_eq!(auths, expected);
    let acct_after = w.usdc_balance(&account);
    let keeper_got = usdc.balance(&keeper);
    println!(
        "[2 rescue] HF {} -> {}, repaid {}, fee_bps {}, fee {}, account USDC {} -> {}, keeper got {}",
        fmt7(report.hf_before), fmt7(report.hf_after), fmt7(report.repaid), report.fee_bps,
        fmt7(report.fee), fmt7(acct_before), fmt7(acct_after), fmt7(keeper_got)
    );
    assert_eq!(keeper_got, fee); // F1 keeper gets the fee it named
    assert_eq!(report.fee, fee);
    assert_eq!(acct_before - acct_after, q.amount + fee);
    assert!(report.hf_after >= TARGET || acct_after == 0);
    let arm = delegate.get_arm(&account).unwrap();
    assert!(arm.repay_used && arm.fee_used);

    // F4. A second fee transfer with the same (keeper, fee) is refused.
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], fee_invocation(&w, &account, &keeper, fee))]);
    let (res, ev) = expect_fail(env, "F4 second fee", || usdc.try_transfer(&account, &keeper, &fee));
    assert!(res.is_err());
    assert_code(&ev, 218, "F4 second fee");

    // 7. Reusing the consumed repay context.
    let small = req(env, REPAY, &w.usdc, 1 * S7);
    let root = submit_invocation(&w, &account, &account, &account, &small, Some((&w.usdc, 1 * S7)));
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (res, ev) = expect_fail(env, "7 consumed arm", || w.pool().try_submit(&account, &account, &account, &small));
    assert!(res.is_err());
    assert_code(&ev, 203, "7 consumed arm");
    env.set_auths(&[]);
    assert_eq!(guard.try_rescue(&account, &keeper, &(1 * S7), &0).err(), Some(Ok(GuardError::HfAboveTrigger)));

    // An outstanding, unused arm, simulated by mocking only the guard's auth of
    // `arm` (the real guard never leaves one behind).
    let armed = 100 * S7;
    let armed_fee = 1 * S7;
    env.mock_auths(&[MockAuth {
        address: &guard_id,
        invoke: &MockAuthInvoke {
            contract: &delegate_id,
            fn_name: "arm",
            args: (account.clone(), armed, armed_fee, keeper.clone()).into_val(env),
            sub_invokes: &[],
        },
    }]);
    delegate.arm(&account, &armed, &armed_fee, &keeper);

    // F5. Fee before the repay.
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], fee_invocation(&w, &account, &keeper, armed_fee))]);
    let (res, ev) = expect_fail(env, "F5 fee before repay", || usdc.try_transfer(&account, &keeper, &armed_fee));
    assert!(res.is_err());
    assert_code(&ev, 217, "F5 fee before repay");

    // F2. Fee to an address other than the armed keeper.
    let other = Address::generate(env);
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], fee_invocation(&w, &account, &other, armed_fee))]);
    let (res, ev) = expect_fail(env, "F2 fee to other", || usdc.try_transfer(&account, &other, &armed_fee));
    assert!(res.is_err());
    assert_code(&ev, 215, "F2 fee to other");

    // F3. Fee above the armed fee.
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], fee_invocation(&w, &account, &keeper, armed_fee + 1))]);
    let (res, ev) = expect_fail(env, "F3 fee above armed", || usdc.try_transfer(&account, &keeper, &(armed_fee + 1)));
    assert!(res.is_err());
    assert_code(&ev, 216, "F3 fee above armed");

    // 4a. Borrow.
    let borrow = req(env, BORROW, &w.usdc, 10 * S7);
    let root = submit_invocation(&w, &account, &account, &account, &borrow, None);
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (res, ev) = expect_fail(env, "4a borrow", || w.pool().try_submit(&account, &account, &account, &borrow));
    assert!(res.is_err());
    assert_code(&ev, 207, "4a borrow");

    // 4b. WithdrawCollateral.
    let wd = req(env, WITHDRAW_COLLATERAL, &w.xlm, 10 * S7);
    let root = submit_invocation(&w, &account, &account, &account, &wd, None);
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (res, ev) = expect_fail(env, "4b withdraw", || w.pool().try_submit(&account, &account, &account, &wd));
    assert!(res.is_err());
    assert_code(&ev, 207, "4b withdraw");

    // 5. Repay over the armed amount.
    let over = req(env, REPAY, &w.usdc, armed + 1);
    let root = submit_invocation(&w, &account, &account, &account, &over, Some((&w.usdc, armed + 1)));
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (res, ev) = expect_fail(env, "5 over arm", || w.pool().try_submit(&account, &account, &account, &over));
    assert!(res.is_err());
    assert_code(&ev, 209, "5 over arm");

    // 6a. `to` is the keeper.
    let ok = req(env, REPAY, &w.usdc, armed);
    let root = submit_invocation(&w, &account, &account, &keeper_spender, &ok, Some((&w.usdc, armed)));
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (res, ev) = expect_fail(env, "6a to=keeper", || w.pool().try_submit(&account, &account, &keeper_spender, &ok));
    assert!(res.is_err());
    assert_code(&ev, 206, "6a to=keeper");

    // 6b. `spender` is the keeper.
    let keeper_root = submit_invocation(&w, &account, &keeper_spender, &account, &ok, Some((&w.usdc, armed)));
    let account_root = submit_invocation(&w, &account, &keeper_spender, &account, &ok, None);
    env.set_auths(&[open_entry(&w, &keeper_spender, keeper_root), delegated_entry(&w, &account, &[&delegate_id], account_root)]);
    let (res, ev) = expect_fail(env, "6b spender=keeper", || w.pool().try_submit(&account, &keeper_spender, &account, &ok));
    assert!(res.is_err());
    assert_code(&ev, 206, "6b spender=keeper");

    // H. Hostile account: a second Parachute-style account the attacker owns,
    // also delegating to the rescue delegate, tries
    // pool.submit(from = victim, spender = attacker, to = attacker, [Repay])
    // while the victim is armed.
    let attacker_key = SigningKey::from_bytes(&[66u8; 32]);
    let attacker_pk = BytesN::from_array(env, &attacker_key.verifying_key().to_bytes());
    let attacker = env.register(account::Account, (attacker_pk, Some(delegate_id.clone())));
    let hostile = req(env, REPAY, &w.usdc, armed);
    let with_pull = submit_invocation(&w, &account, &attacker, &attacker, &hostile, Some((&w.usdc, armed)));
    let no_pull = submit_invocation(&w, &account, &attacker, &attacker, &hostile, None);

    // H1: both the attacker's and the victim's parts go through the rescue delegate.
    env.set_auths(&[
        delegated_entry(&w, &attacker, &[&delegate_id], with_pull.clone()),
        delegated_entry(&w, &account, &[&delegate_id], no_pull.clone()),
    ]);
    let (res, ev) = expect_fail(env, "H1 hostile, attacker delegated", || w.pool().try_submit(&account, &attacker, &attacker, &hostile));
    assert!(res.is_err());
    assert_code(&ev, 206, "H1 hostile, attacker delegated");
    print_failed_account(&ev, "H1", &account, &attacker);

    // H2: the attacker signs its own spender part with its owner key; only the
    // victim's `from` part goes through the delegate.
    env.set_auths(&[
        owner_entry(&w, &attacker, &attacker_key, with_pull),
        delegated_entry(&w, &account, &[&delegate_id], no_pull),
    ]);
    let (res, ev) = expect_fail(env, "H2 hostile, attacker signed", || w.pool().try_submit(&account, &attacker, &attacker, &hostile));
    assert!(res.is_err());
    assert_code(&ev, 206, "H2 hostile, attacker signed");
    print_failed_account(&ev, "H2", &account, &attacker);

    // Every refusal rolled back: the victim's arm is untouched.
    let arm = delegate.get_arm(&account).unwrap();
    assert!(!arm.repay_used && !arm.fee_used);

    // 9. Owner's own ed25519-signed submit still works.
    let pos_before = w.pool().get_positions(&account).collateral.get(0).unwrap();
    let more = req(env, SUPPLY_COLLATERAL, &w.xlm, 500 * S7);
    let root = submit_invocation(&w, &account, &account, &account, &more, Some((&w.xlm, 500 * S7)));
    env.set_auths(&[owner_entry(&w, &account, &r.owner_key, root)]);
    w.pool().submit(&account, &account, &account, &more);
    let pos_after = w.pool().get_positions(&account).collateral.get(0).unwrap();
    println!("[9 owner] XLM collateral bTokens {} -> {}", fmt7(pos_before), fmt7(pos_after));
    assert_eq!(pos_after - pos_before, 500 * S7);

    // 9b. Wrong key refused (enforcing mode is really on).
    let wrong = SigningKey::from_bytes(&[9u8; 32]);
    let root = submit_invocation(&w, &account, &account, &account, &more, Some((&w.xlm, 500 * S7)));
    env.set_auths(&[owner_entry(&w, &account, &wrong, root)]);
    let (res, ev) = expect_fail(env, "9b wrong key", || w.pool().try_submit(&account, &account, &account, &more));
    assert!(res.is_err());
    assert!(ev.iter().any(|e| e.contains("failed ED25519 verification")));
}

/// Which account's auth failed, per the host's "failed account authentication" event.
fn print_failed_account(ev: &[std::string::String], label: &str, victim: &Address, attacker: &Address) {
    let line = ev.iter().find(|e| e.contains("failed account authentication")).cloned().unwrap_or_default();
    let who = if line.contains(&std::format!("{:?}", victim).replace("Contract(", "").replace(')', "")) {
        "victim"
    } else if line.contains(&std::format!("{:?}", attacker).replace("Contract(", "").replace(')', "")) {
        "attacker"
    } else {
        "unparsed"
    };
    println!("[{label}] failed account authentication -> {who}: {}", first_line(&line));
}

// ---------- item 1: quote survives interest drift ----------

#[test]
fn keeper_quote_survives_10_ledgers_of_interest() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(0_2450000);

    let q = guard.quote(&r.account);
    let d_rate_0 = w.pool().get_reserve(&w.usdc).data.d_rate;
    let entries = rescue_entries(&w, &r, &keeper, q.amount, q.suggested_fee);

    // 10 ledgers later (5 s each), interest accrues on the debt.
    env.ledger().with_mut(|l| {
        l.sequence_number += 10;
        l.timestamp += 50;
    });
    let q2 = guard.quote(&r.account);
    let d_rate_1 = w.pool().get_reserve(&w.usdc).data.d_rate;
    println!(
        "[drift] d_rate {} -> {}; needed {} -> {}; fee_bps {} -> {}; hf {} -> {}",
        d_rate_0, d_rate_1, fmt7(q.needed_amount), fmt7(q2.needed_amount), q.fee_bps, q2.fee_bps, fmt7(q.hf), fmt7(q2.hf)
    );
    assert!(d_rate_1 > d_rate_0);
    assert!(q2.needed_amount > q.needed_amount); // a guard-computed R would no longer match the old entry

    env.set_auths(&entries);
    let report = guard.rescue(&r.account, &keeper, &q.amount, &q.suggested_fee);
    println!(
        "[drift] rescue with the old quote: OK, repaid {} fee {}, HF {} -> {}",
        fmt7(report.repaid), fmt7(report.fee), fmt7(report.hf_before), fmt7(report.hf_after)
    );
    assert_eq!(report.repaid, q.amount);
    assert_eq!(report.fee, q.suggested_fee);
}

// ---------- keeper-named fee vs price ticks ----------

fn print_quote(label: &str, q: &guard::RescueQuote) {
    println!(
        "[{label}] hf={} needed_amount={} amount={} fee_bps={} max_fee={} suggested_fee={} hf_after={}",
        fmt7(q.hf), fmt7(q.needed_amount), fmt7(q.amount), q.fee_bps, fmt7(q.max_fee), fmt7(q.suggested_fee), fmt7(q.hf_after)
    );
}

/// Last round this failed (fee pinned from a guard-computed curve). Now the
/// keeper names the fee and a downtick only raises the bound.
#[test]
fn price_tick_down_suggested_fee_succeeds() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(0_2450000);
    let q = guard.quote(&r.account);
    print_quote("down: quote at $0.2450", &q);
    let entries = rescue_entries(&w, &r, &keeper, q.amount, q.suggested_fee);

    w.set_xlm(0_2449000); // -0.04% between simulation and inclusion
    let q2 = guard.quote(&r.account);
    print_quote("down: live at $0.2449", &q2);
    assert!(q2.fee_bps > q.fee_bps);

    env.set_auths(&entries);
    let report = guard.rescue(&r.account, &keeper, &q.amount, &q.suggested_fee);
    println!(
        "[down] rescue OK: repaid {} fee {} (bound now {} bps), HF {} -> {}",
        fmt7(report.repaid), fmt7(report.fee), report.fee_bps, fmt7(report.hf_before), fmt7(report.hf_after)
    );
    assert_eq!(report.fee, q.suggested_fee);
    assert_eq!(TokenClient::new(env, &w.usdc).balance(&keeper), q.suggested_fee);
}

/// An uptick lowers the bound: the old max_fee is refused, the suggested fee clears.
#[test]
fn price_tick_up_old_max_fee_refused_suggested_fee_succeeds() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(0_2450000);
    let q = guard.quote(&r.account);
    print_quote("up: quote at $0.2450", &q);

    w.set_xlm(0_2451000); // +0.04%
    let q2 = guard.quote(&r.account);
    print_quote("up: live at $0.2451", &q2);
    let live_max = q.amount * q2.fee_bps / 10_000;
    assert!(q2.fee_bps < q.fee_bps);
    assert!(q.max_fee > live_max && q.suggested_fee <= live_max);

    env.set_auths(&rescue_entries(&w, &r, &keeper, q.amount, q.max_fee));
    let refused = guard.try_rescue(&r.account, &keeper, &q.amount, &q.max_fee);
    println!("[up] old max_fee {} vs live bound {} -> {:?}", fmt7(q.max_fee), fmt7(live_max), refused);
    assert_eq!(refused.err(), Some(Ok(GuardError::FeeAboveBound)));

    env.set_auths(&rescue_entries(&w, &r, &keeper, q.amount, q.suggested_fee));
    let report = guard.rescue(&r.account, &keeper, &q.amount, &q.suggested_fee);
    println!(
        "[up] suggested_fee {} -> OK, repaid {}, HF {} -> {}",
        fmt7(report.fee), fmt7(report.repaid), fmt7(report.hf_before), fmt7(report.hf_after)
    );
    assert_eq!(report.fee, q.suggested_fee);
}

/// A keeper may waive the fee: one auth entry, no fee transfer.
#[test]
fn zero_fee_single_entry_succeeds() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(0_2450000);
    let q = guard.quote(&r.account);

    let entries = rescue_entries(&w, &r, &keeper, q.amount, 0);
    assert_eq!(entries.len(), 1);
    env.set_auths(&entries);
    let before = w.usdc_balance(&r.account);
    let report = guard.rescue(&r.account, &keeper, &q.amount, &0);
    let auths = env.auths();
    println!(
        "[fee 0] entries built: {}, authorizations used: {}, repaid {}, HF {} -> {}",
        entries.len(), auths.len(), fmt7(report.repaid), fmt7(report.hf_before), fmt7(report.hf_after)
    );
    assert_eq!(auths.len(), 1);
    assert_eq!(report.fee, 0);
    assert_eq!(before - w.usdc_balance(&r.account), q.amount);
    assert_eq!(TokenClient::new(env, &w.usdc).balance(&keeper), 0);
    let arm = RescueDelegateClient::new(env, &r.delegate).get_arm(&r.account).unwrap();
    assert!(arm.repay_used && !arm.fee_used && arm.fee == 0);
}

// ---------- item 4: i128-scale balances ----------

mod mock_pool {
    use super::pool::{Positions, Reserve};
    use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, Vec};
    #[contracttype]
    enum K {
        Pos,
        List,
        Res(Address),
    }
    #[contract]
    pub struct MockPool;
    #[contractimpl]
    impl MockPool {
        pub fn set(e: Env, positions: Positions, reserves: Vec<Reserve>) {
            let mut list = Vec::new(&e);
            for r in reserves.iter() {
                list.push_back(r.asset.clone());
                e.storage().instance().set(&K::Res(r.asset.clone()), &r);
            }
            e.storage().instance().set(&K::List, &list);
            e.storage().instance().set(&K::Pos, &positions);
        }
        pub fn get_positions(e: Env, _address: Address) -> Positions {
            e.storage().instance().get(&K::Pos).unwrap()
        }
        pub fn get_reserve_list(e: Env) -> Vec<Address> {
            e.storage().instance().get(&K::List).unwrap()
        }
        pub fn get_reserve(e: Env, asset: Address) -> Reserve {
            e.storage().instance().get(&K::Res(asset)).unwrap()
        }
    }
}

#[test]
fn i128_scale_positions_give_typed_error_not_panic() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let oracle = env.register(DemoOracle, (Address::generate(&env),));
    let oc = DemoOracleClient::new(&env, &oracle);
    oc.set_price(&oc.address, &xlm, &0_3000000);
    oc.set_price(&oc.address, &usdc, &1_0000000);

    let reserve = |asset: &Address, index: u32, c_factor: u32, l_factor: u32| pool::Reserve {
        asset: asset.clone(),
        config: pool::ReserveConfig {
            index,
            decimals: 7,
            c_factor,
            l_factor,
            util: 0_5000000,
            max_util: 0_9500000,
            r_base: 0_0100000,
            r_one: 0_0500000,
            r_two: 0_5000000,
            r_three: 1_5000000,
            reactivity: 0_0000020,
            supply_cap: i128::MAX,
            enabled: true,
        },
        data: pool::ReserveData {
            b_rate: 1_000_000_000_000,
            b_supply: i128::MAX,
            backstop_credit: 0,
            d_rate: 1_000_000_000_000,
            d_supply: i128::MAX,
            ir_mod: 1_0000000,
            last_time: 0,
        },
        scalar: 1_0000000,
    };
    let huge = i128::MAX / 3;
    let pool_id = env.register(mock_pool::MockPool, ());
    mock_pool::MockPoolClient::new(&env, &pool_id).set(
        &pool::Positions {
            collateral: soroban_sdk::map![&env, (0u32, huge)],
            liabilities: soroban_sdk::map![&env, (1u32, huge)],
            supply: soroban_sdk::map![&env],
        },
        &vec![&env, reserve(&xlm, 0, 0_7500000, 0), reserve(&usdc, 1, 0_9000000, 0_9500000)],
    );

    let guard_id = env.register(Guard, (pool_id.clone(), oracle.clone(), usdc.clone(), Address::generate(&env)));
    let guard = GuardClient::new(&env, &guard_id);
    let account = Address::generate(&env);
    guard.register(&account, &TRIGGER, &TARGET, &CAP);
    StellarAssetClient::new(&env, &usdc).mint(&account, &(1_000 * S7));
    env.set_auths(&[]);

    let q = guard.try_quote(&account);
    let res = guard.try_rescue(&account, &Address::generate(&env), &(100 * S7), &0);
    println!("[i128 scale] quote -> {q:?}; rescue -> {res:?}");
    assert_eq!(q.err(), Some(Ok(GuardError::MathOverflow)));
    assert_eq!(res.err(), Some(Ok(GuardError::MathOverflow)));
}

// ---------- DESIGN A2 ----------

#[test]
fn design_a2_merged_guard_and_delegate_reentry() {
    let w = blend_world();
    let env = &w.env;
    let owner_key = SigningKey::from_bytes(&[42u8; 32]);
    let owner_pk = BytesN::from_array(env, &owner_key.verifying_key().to_bytes());

    let merged_id = env.register(merged::MergedGuard, (w.pool.clone(), w.usdc.clone()));
    let account = env.register(account::Account, (owner_pk, Some(merged_id.clone())));
    open_position(&w, &account);
    env.set_auths(&[]);

    let amount = 100 * S7;
    let reqs = req(env, REPAY, &w.usdc, amount);
    let root = submit_invocation(&w, &account, &account, &account, &reqs, Some((&w.usdc, amount)));
    env.set_auths(&[delegated_entry(&w, &account, &[&merged_id], root)]);
    let (r, ev) = expect_fail(env, "A2 merged", || merged::MergedGuardClient::new(env, &merged_id).try_rescue(&account, &amount));
    assert!(r.is_err());
    let reentry = ev.iter().find(|e| e.contains("re-entry")).cloned();
    println!("[A2 merged] diagnostic: {}", reentry.as_deref().map(first_line).unwrap_or("(no re-entry event)"));
    for e in ev.iter().filter(|e| e.contains("error") || e.contains("Error")).take(6) {
        println!("  event: {}", first_line(e));
    }
    assert!(reentry.is_some(), "expected the host to refuse re-entry into the merged contract");
}

/// The testnet "twin": the same account contract deployed with no rescue
/// delegate. A delegated entry naming the real rescue delegate is refused with
/// UnknownDelegate (102), while the owner's own signature still works.
#[test]
fn twin_without_delegate_refuses_delegated_auth() {
    let w = blend_world();
    let r = rig(&w);
    let env = &w.env;
    let twin_key = SigningKey::from_bytes(&[7u8; 32]);
    let twin_pk = BytesN::from_array(env, &twin_key.verifying_key().to_bytes());
    let twin = env.register(account::Account, (twin_pk, None::<Address>));
    open_position(&w, &twin);
    w.restamp_prices(0_3000000);
    assert_eq!(account::AccountClient::new(env, &twin).rescue_delegate(), None);
    env.set_auths(&[]);

    // guard.health works for any account, registered or not, and matches quote.hf.
    let g = GuardClient::new(env, &r.guard);
    assert_eq!(g.try_quote(&twin).err(), Some(Ok(GuardError::NotRegistered)));
    println!("health at $0.30: protected {} twin {}", fmt7(g.health(&r.account)), fmt7(g.health(&twin)));
    w.set_xlm(0_2450000);
    let (hp, ht) = (g.health(&r.account), g.health(&twin));
    println!("health at $0.245: protected {} twin {}", fmt7(hp), fmt7(ht));
    assert_eq!(hp, g.quote(&r.account).hf);
    assert!(ht < TRIGGER);

    let amount = 100 * S7;
    let reqs = req(env, REPAY, &w.usdc, amount);
    let root = submit_invocation(&w, &twin, &twin, &twin, &reqs, Some((&w.usdc, amount)));
    env.set_auths(&[delegated_entry(&w, &twin, &[&r.delegate], root)]);
    let (res, ev) = expect_fail(env, "twin delegated", || w.pool().try_submit(&twin, &twin, &twin, &reqs));
    assert!(res.is_err());
    assert_code(&ev, 102, "twin delegated");

    // The owner path is unaffected.
    let before = w.pool().get_positions(&twin).liabilities.get(1).unwrap();
    let root = submit_invocation(&w, &twin, &twin, &twin, &reqs, Some((&w.usdc, amount)));
    env.set_auths(&[owner_entry(&w, &twin, &twin_key, root)]);
    w.pool().submit(&twin, &twin, &twin, &reqs);
    let after = w.pool().get_positions(&twin).liabilities.get(1).unwrap();
    println!("twin owner repay: d_tokens {} -> {}", before, after);
    assert!(after < before);
}
