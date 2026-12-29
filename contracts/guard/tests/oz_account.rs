//! OpenZeppelin smart accounts rescued by the frozen guard through the Parachute policy.
//!
//! The account is OpenZeppelin Contracts for Stellar v0.8.0's multisig example
//! (contracts/oz/account, unchanged) and the adapter is contracts/oz/policy, both built in their
//! own soroban-sdk 28 workspace and imported here as wasm (contracts/oz/wasm, checked against a
//! fresh build by `npm run verify:wasm`). The guard and rescue_delegate are this workspace's
//! frozen crates, and the pool is the vendored Blend v2.1 wasm (`--features blend-mainnet` runs
//! the mainnet copies).
//!
//! The account's Default rule (id 0) has one signer, `Delegated(owner)`, where the owner is an
//! ed25519 key (`KeyOwner`). The owner adds two rules with no signers and the policy:
//! `CallContract(pool)` (id 1) and `CallContract(debt asset)` (id 2). Setup runs under
//! `mock_all_auths`; every path under test runs in enforcing mode with explicit entries. OZ's own
//! errors (packages/accounts/src/smart_account/mod.rs:588-626): 3000 ContextRuleNotFound, 3002
//! UnvalidatedContext, 3016 UnauthorizedSigner.

#![cfg(test)]

mod common;

use common::*;
use ed25519_dalek::{Signer as _, SigningKey};
use guard::{Guard, GuardClient, GuardError};
use rescue_delegate::{RescueDelegate, RescueDelegateClient};
use soroban_sdk::{
    contracttype,
    testutils::{storage::Instance as _, storage::Persistent as _, Address as _, Events as _, Ledger, MockAuth, MockAuthInvoke},
    token::TokenClient,
    vec,
    xdr::{ScVal, SorobanAuthorizationEntry, SorobanAuthorizedInvocation},
    Address, Bytes, BytesN, Env, IntoVal, Map, String, Val, Vec,
};

mod oz {
    soroban_sdk::contractimport!(file = "../oz/wasm/oz_account.wasm");
}
mod policy {
    soroban_sdk::contractimport!(file = "../oz/wasm/parachute_policy.wasm");
}

const POOL_RULE: u32 = 1;
const DEBT_RULE: u32 = 2;
const OWNER_RULE: u32 = 0;
const CRASH: i128 = 0_2250000;

// contracts/oz/policy/src/lib.rs
const NOT_INSTALLED: u32 = 701;
const NOT_ARMED: u32 = 702;
const ARM_STALE: u32 = 703;
const WRONG_REQUEST_TYPE: u32 = 706;
const REPAY_USED: u32 = 711;
const WRONG_PULL: u32 = 712;
const WRONG_FEE_RECIPIENT: u32 = 715;
const FEE_USED: u32 = 717;
const WRONG_RULE_TYPE: u32 = 721;
const PAUSED: u32 = 722;
const ALREADY_INSTALLED: u32 = 723;
const TTL_EXTEND_TO: u32 = 3_110_400 - 1;
const OZ_UNVALIDATED_CONTEXT: u32 = 3002;
const OZ_CONTEXT_RULE_NOT_FOUND: u32 = 3000;
const OZ_UNAUTHORIZED_SIGNER: u32 = 3016;

/// The policy's storage key, mirrored to read its TTL.
#[contracttype]
enum PolicyKey {
    Config,
    Account(Address),
    Use(Address),
}

struct OzRig {
    guard: Address,
    delegate: Address,
    policy: Address,
    account: Address,
    owner: Address,
    owner_key: SigningKey,
}

impl OzRig {
    fn guard<'a>(&self, w: &'a World) -> GuardClient<'a> {
        GuardClient::new(&w.env, &self.guard)
    }
    fn policy<'a>(&self, w: &'a World) -> policy::Client<'a> {
        policy::Client::new(&w.env, &self.policy)
    }
    fn oz<'a>(&self, w: &'a World) -> oz::Client<'a> {
        oz::Client::new(&w.env, &self.account)
    }
}

fn policies(env: &Env, policy: &Address) -> Map<Address, Val> {
    let mut m = Map::new(env);
    m.set(policy.clone(), ().into_val(env));
    m
}

/// The frozen guard pair, the policy, an OZ account owned by one key with the two Parachute rules,
/// the scenario loan (10,000 XLM, 1,710 USDC, 400 USDC kept), registered; then enforcing mode.
fn oz_rig(w: &World) -> OzRig {
    let env = &w.env;
    env.mock_all_auths();
    let owner_key = SigningKey::from_bytes(&[42u8; 32]);
    let owner = key_owner(env, &owner_key);
    let guard = Address::generate(env);
    let delegate = env.register(RescueDelegate, (guard.clone(), w.pool.clone(), w.usdc.clone()));
    env.register_at(&guard, Guard, (w.pool.clone(), w.usdc.clone(), delegate.clone()));
    let policy = env.register(policy::WASM, (delegate.clone(),));
    let account = env.register(oz::WASM, (vec![env, oz::Signer::Delegated(owner.clone())], Map::<Address, Val>::new(env)));
    let acct = oz::Client::new(env, &account);
    let r1 = acct.add_context_rule(
        &oz::ContextRuleType::CallContract(w.pool.clone()),
        &String::from_str(env, "parachute pool"),
        &None,
        &vec![env],
        &policies(env, &policy),
    );
    let r2 = acct.add_context_rule(
        &oz::ContextRuleType::CallContract(w.usdc.clone()),
        &String::from_str(env, "parachute debt"),
        &None,
        &vec![env],
        &policies(env, &policy),
    );
    assert_eq!((r1.id, r2.id), (POOL_RULE, DEBT_RULE));
    open_position_with(w, &account, &PositionParams::default());
    GuardClient::new(env, &guard).register(&account, &TRIGGER, &TARGET, &CAP);
    env.ledger().with_mut(|l| l.timestamp += 30 * DAY);
    w.restamp_prices(0_3000000);
    env.set_auths(&[]);
    OzRig { guard, delegate, policy, account, owner, owner_key }
}

// ---------- entries ----------

fn payload(env: &Env, signers: &[&Address], ids: &[u32]) -> ScVal {
    let mut m: Map<oz::Signer, Bytes> = Map::new(env);
    for s in signers {
        m.set(oz::Signer::Delegated((*s).clone()), Bytes::new(env));
    }
    let mut v: Vec<u32> = Vec::new(env);
    for i in ids {
        v.push_back(*i);
    }
    sc(env, oz::AuthPayload { signers: m, context_rule_ids: v })
}

/// An OZ account entry with no signers, naming `ids` (one per context, depth first): what a keeper sends.
fn keeper_entry(w: &World, account: &Address, ids: &[u32], root: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
    let (nonce, exp) = (w.next_nonce(), w.env.ledger().sequence() + 100);
    v2_entry(account, nonce, exp, payload(&w.env, &[], ids), root)
}

/// The owner path: the OZ entry names `Delegated(owner)` and the rules, and the owner (a key
/// account) authorizes `account.__check_auth(AuthDigestPreimage)` (storage.rs:396-412
/// `authenticate`), signed by `key`.
fn owner_entries(w: &World, r: &OzRig, key: &SigningKey, ids: &[u32], root: SorobanAuthorizedInvocation) -> std::vec::Vec<SorobanAuthorizationEntry> {
    let env = &w.env;
    let (nonce, exp) = (w.next_nonce(), env.ledger().sequence() + 100);
    let digest = v2_payload(env, &r.account, nonce, exp, &root);
    let account_entry = v2_entry(&r.account, nonce, exp, payload(env, &[&r.owner], ids), root);
    let mut v: Vec<u32> = Vec::new(env);
    for i in ids {
        v.push_back(*i);
    }
    let preimage = oz::AuthDigestPreimage { account: r.account.clone(), signature_payload: BytesN::from_array(env, &digest), context_rule_ids: v };
    let owner_root = invocation(env, &r.account, "__check_auth", std::vec![sc(env, preimage)], std::vec![]);
    let (once, oexp) = (w.next_nonce(), env.ledger().sequence() + 100);
    let sig = key.sign(&v2_payload(env, &r.owner, once, oexp, &owner_root)).to_bytes();
    let owner_entry = v2_entry(&r.owner, once, oexp, sc(env, BytesN::from_array(env, &sig)), owner_root);
    std::vec![account_entry, owner_entry]
}

/// What a keeper attaches to `guard.rescue` for an OZ account: the repay entry (`pool.submit` and
/// the pool's pull, rules [pool, debt]) and the fee entry (rule [debt]).
fn oz_rescue_entries(w: &World, r: &OzRig, keeper: &Address, reqs: &Vec<pool::Request>, amount: i128, fee: i128) -> std::vec::Vec<SorobanAuthorizationEntry> {
    let a = &r.account;
    let mut v = std::vec![keeper_entry(w, a, &[POOL_RULE, DEBT_RULE], submit_invocation(w, a, a, a, reqs, Some((&w.usdc, amount))))];
    if fee > 0 {
        v.push(keeper_entry(w, a, &[DEBT_RULE], fee_invocation(w, a, keeper, fee)));
    }
    v
}

fn transfer_invocation(w: &World, from: &Address, to: &Address, amount: i128) -> SorobanAuthorizedInvocation {
    let env = &w.env;
    invocation(env, &w.usdc, "transfer", std::vec![sc(env, from.clone()), sc(env, to.clone()), sc(env, amount)], std::vec![])
}

/// Runs a keeper rescue at the guard's quote; returns the amount, the fee and the guard's report.
fn rescue(w: &World, r: &OzRig, keeper: &Address) -> (i128, i128, guard::RescueReport) {
    let q = r.guard(w).quote(&r.account);
    let reqs = if w.has_auction(&r.account) { auction_requests(w, &r.account, q.amount) } else { req(&w.env, REPAY, &w.usdc, q.amount) };
    w.env.set_auths(&oz_rescue_entries(w, r, keeper, &reqs, q.amount, q.suggested_fee));
    lift_budget(&w.env);
    let report = r.guard(w).rescue(&r.account, keeper, &q.amount, &q.suggested_fee);
    (q.amount, q.suggested_fee, report)
}

fn next_ledger(w: &World) {
    w.env.ledger().with_mut(|l| {
        l.sequence_number += 1;
        l.timestamp += 5;
    });
}

// ---------- tests ----------

#[test]
fn oz_account_is_rescued_by_the_frozen_guard() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let keeper = Address::generate(env);
    assert_eq!(r.policy(&w).rules(&r.account), policy::RuleIds { pool: POOL_RULE, debt: DEBT_RULE });
    assert!(!r.policy(&w).paused(&r.account));
    assert_eq!(r.policy(&w).config().delegate, r.delegate);

    // Healthy: the guard refuses before any auth is asked for.
    assert_eq!(r.guard(&w).try_rescue(&r.account, &keeper, &(100 * S7), &0).err(), Some(Ok(GuardError::HfAboveTrigger)));

    w.set_xlm(0_2450000);
    let before = r.guard(&w).health(&r.account);
    let acct_before = w.usdc_balance(&r.account);
    let (amount, fee, report) = rescue(&w, &r, &keeper);
    let auths = env.auths();
    let guard_events = env.events().all().filter_by_contract(&r.guard).events().len();
    assert_fits_mainnet(env, "oz rescue");
    let after = r.guard(&w).health(&r.account);
    println!(
        "[oz rescue] HF {} -> {} (live {}), repaid {}, fee {} ({} bps)",
        fmt7(report.hf_before), fmt7(report.hf_after), fmt7(after), fmt7(report.repaid), fmt7(report.fee), report.fee_bps
    );
    assert!(before < TRIGGER);
    assert!(report.hf_after >= TRIGGER && after >= TRIGGER);
    // repaid is the debt before minus after (guard RescueReport), within a stroop of the amount sent.
    assert!((report.repaid - amount).abs() <= 1);
    assert_eq!(w.usdc_balance(&keeper), fee);
    assert_eq!(w.usdc_balance(&r.account), acct_before - amount - fee);
    // The account authorized exactly the two invocations, nothing else.
    assert_eq!(auths.len(), 2);
    assert!(auths.iter().all(|(a, _)| a == &r.account));
    // The policy keeps the use flags; the delegate's own flags are never set for an OZ account.
    let u = r.policy(&w).get_use(&r.account).unwrap();
    assert!(u.repay_used && u.fee_used && u.pull_pending == 0 && u.ledger == env.ledger().sequence());
    let arm = RescueDelegateClient::new(env, &r.delegate).get_arm(&r.account).unwrap();
    assert!(!arm.repay_used && !arm.fee_used);
    // The guard's rescue event.
    assert_eq!(guard_events, 1);
}

#[test]
fn oz_account_auction_is_cancelled_by_the_rescue() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let keeper = Address::generate(env);
    w.set_xlm(CRASH);
    let auction = {
        let bid = vec![env, w.usdc.clone()];
        let lot = vec![env, w.xlm.clone()];
        (1..=100u32).find_map(|pct| w.pool().try_new_auction(&0, &r.account, &bid, &lot, &pct).ok().and_then(|x| x.ok())).expect("a valid percent")
    };
    // k = 50 into the auction (auction.rs:214-218), 5 s per ledger as on testnet.
    env.ledger().with_mut(|l| {
        let target = auction.block + 50;
        l.timestamp += 5 * u64::from(target - l.sequence_number);
        l.sequence_number = target;
    });
    assert!(w.has_auction(&r.account));
    let (amount, fee, report) = rescue(&w, &r, &keeper);
    let auths = env.auths();
    assert_fits_mainnet(env, "oz auction rescue");
    println!("[oz auction rescue] HF {} -> {}, repaid {}, fee {}, auction left: {}", fmt7(report.hf_before), fmt7(report.hf_after), fmt7(report.repaid), fmt7(fee), w.has_auction(&r.account));
    assert!(report.hf_before < S7);
    assert!(!w.has_auction(&r.account));
    assert!(report.hf_after >= TRIGGER);
    assert_eq!(w.usdc_balance(&keeper), fee);
    // The submit the account authorized carried [Repay, DeleteLiquidationAuction(account, 0)].
    let args = (r.account.clone(), r.account.clone(), r.account.clone(), auction_requests(&w, &r.account, amount));
    assert!(auths.iter().any(|(a, inv)| a == &r.account
        && inv.function == soroban_sdk::testutils::AuthorizedFunction::Contract((w.pool.clone(), soroban_sdk::Symbol::new(env, "submit"), args.clone().into_val(env)))));
}

#[test]
fn oz_replay_inside_the_rescue_ledger_is_refused() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let keeper = Address::generate(env);
    let attacker = Address::generate(env);
    w.set_xlm(0_2450000);
    let (_, fee, _) = rescue(&w, &r, &keeper);
    let a = &r.account;
    // Same ledger: the arm is still current, so only the policy's use flags stand in the way.
    assert_eq!(RescueDelegateClient::new(env, &r.delegate).get_arm(a).unwrap().ledger, env.ledger().sequence());
    let bal = w.usdc_balance(a);

    // A second repay through the pool rule.
    let reqs = req(env, REPAY, &w.usdc, 10 * S7);
    env.set_auths(&[keeper_entry(&w, a, &[POOL_RULE, DEBT_RULE], submit_invocation(&w, a, a, a, &reqs, Some((&w.usdc, 10 * S7))))]);
    let (res, ev) = expect_fail(env, "replay repay", || w.pool().try_submit(a, a, a, &reqs));
    assert!(res.is_err());
    assert_code(&ev, REPAY_USED, "replay repay");

    // The fee again, to the armed keeper.
    env.set_auths(&[keeper_entry(&w, a, &[DEBT_RULE], fee_invocation(&w, a, &keeper, fee))]);
    let (res, ev) = expect_fail(env, "replay fee", || TokenClient::new(env, &w.usdc).try_transfer(a, &keeper, &fee));
    assert!(res.is_err());
    assert_code(&ev, FEE_USED, "replay fee");

    // The fee amount to someone else.
    env.set_auths(&[keeper_entry(&w, a, &[DEBT_RULE], transfer_invocation(&w, a, &attacker, fee))]);
    let (res, ev) = expect_fail(env, "fee to attacker", || TokenClient::new(env, &w.usdc).try_transfer(a, &attacker, &fee));
    assert!(res.is_err());
    assert_code(&ev, FEE_USED, "fee to attacker");

    // A transfer to the pool posing as the pull.
    env.set_auths(&[keeper_entry(&w, a, &[DEBT_RULE], transfer_invocation(&w, a, &w.pool, 10 * S7))]);
    let (res, ev) = expect_fail(env, "pull without repay", || TokenClient::new(env, &w.usdc).try_transfer(a, &w.pool, &(10 * S7)));
    assert!(res.is_err());
    assert_code(&ev, WRONG_PULL, "pull without repay");

    // A second guard.rescue in the same ledger, at an amount the guard accepts: HF is now above
    // the trigger, so the guard refuses first.
    assert_eq!(r.guard(&w).try_rescue(a, &keeper, &(10 * S7), &0).err(), Some(Ok(GuardError::HfAboveTrigger)));
    assert_eq!(w.usdc_balance(a), bal);
}

/// The spike's testnet probes (spike/oz/evidence.json on branch spike/oz-account), as tests.
#[test]
fn oz_refusals_from_the_spike() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let keeper = Address::generate(env);
    let attacker = Address::generate(env);
    let a = &r.account;
    let bal = w.usdc_balance(a);
    let reqs = req(env, REPAY, &w.usdc, S7);
    let repay_root = || submit_invocation(&w, a, a, a, &reqs, Some((&w.usdc, S7)));

    // a. A repay through the Parachute rules before any arm.
    env.set_auths(&[keeper_entry(&w, a, &[POOL_RULE, DEBT_RULE], repay_root())]);
    let (res, ev) = expect_fail(env, "a repay, no arm", || w.pool().try_submit(a, a, a, &reqs));
    assert!(res.is_err());
    assert_code(&ev, NOT_ARMED, "a repay, no arm");

    // b. USDC to the attacker through the debt rule, no arm.
    env.set_auths(&[keeper_entry(&w, a, &[DEBT_RULE], transfer_invocation(&w, a, &attacker, S7))]);
    let (res, ev) = expect_fail(env, "b transfer, no arm", || TokenClient::new(env, &w.usdc).try_transfer(a, &attacker, &S7));
    assert!(res.is_err());
    assert_code(&ev, NOT_ARMED, "b transfer, no arm");

    // c. USDC to the attacker through the owner rule with no signature.
    env.set_auths(&[keeper_entry(&w, a, &[OWNER_RULE], transfer_invocation(&w, a, &attacker, S7))]);
    let (res, ev) = expect_fail(env, "c owner rule, no signature", || TokenClient::new(env, &w.usdc).try_transfer(a, &attacker, &S7));
    assert!(res.is_err());
    assert_code(&ev, OZ_UNVALIDATED_CONTEXT, "c owner rule, no signature");

    // d. The keepers' path for Parachute accounts: delegated credentials naming the rescue delegate
    //    (CAP-71). An OZ account's signature is an AuthPayload, so the host cannot hand it a Void one.
    w.set_xlm(0_2450000);
    let q = r.guard(&w).quote(a);
    let qreqs = req(env, REPAY, &w.usdc, q.amount);
    env.set_auths(&[
        delegated_entry(&w, a, &[&r.delegate], submit_invocation(&w, a, a, a, &qreqs, Some((&w.usdc, q.amount)))),
        delegated_entry(&w, a, &[&r.delegate], fee_invocation(&w, a, &keeper, q.suggested_fee)),
    ]);
    lift_budget(env);
    let (res, ev) = expect_fail(env, "d CAP-71 delegate path", || r.guard(&w).try_rescue(a, &keeper, &q.amount, &q.suggested_fee));
    assert!(res.is_err());
    assert!(ev.iter().any(|e| e.contains("Error(Auth,") || e.contains("Error(Value,")), "an auth or value error, not a contract refusal");
    assert_eq!(w.usdc_balance(a), bal);

    // A real rescue, then e: the same repay one ledger later.
    rescue(&w, &r, &keeper);
    next_ledger(&w);
    w.restamp_prices(0_2450000);
    env.set_auths(&[keeper_entry(&w, a, &[POOL_RULE, DEBT_RULE], repay_root())]);
    let (res, ev) = expect_fail(env, "e repay, later ledger", || w.pool().try_submit(a, a, a, &reqs));
    assert!(res.is_err());
    assert_code(&ev, ARM_STALE, "e repay, later ledger");
    // b2. USDC to the armed keeper, later ledger.
    env.set_auths(&[keeper_entry(&w, a, &[DEBT_RULE], fee_invocation(&w, a, &keeper, S7))]);
    let (res, ev) = expect_fail(env, "b2 transfer to keeper, later ledger", || TokenClient::new(env, &w.usdc).try_transfer(a, &keeper, &S7));
    assert!(res.is_err());
    assert_code(&ev, ARM_STALE, "b2 transfer to keeper, later ledger");
    // A rule id the account does not have.
    env.set_auths(&[keeper_entry(&w, a, &[9], transfer_invocation(&w, a, &attacker, S7))]);
    let (res, ev) = expect_fail(env, "unknown rule", || TokenClient::new(env, &w.usdc).try_transfer(a, &attacker, &S7));
    assert!(res.is_err());
    assert_code(&ev, OZ_CONTEXT_RULE_NOT_FOUND, "unknown rule");
    // The pool rule named for a transfer: OZ checks the rule's contract.
    env.set_auths(&[keeper_entry(&w, a, &[POOL_RULE], transfer_invocation(&w, a, &attacker, S7))]);
    let (res, ev) = expect_fail(env, "pool rule for a transfer", || TokenClient::new(env, &w.usdc).try_transfer(a, &attacker, &S7));
    assert!(res.is_err());
    assert_code(&ev, OZ_UNVALIDATED_CONTEXT, "pool rule for a transfer");
}

/// g. A fee above the guard's bound: the guard refuses before arming (FeeAboveBound 316).
#[test]
fn oz_fee_above_the_bound_is_refused() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let keeper = Address::generate(env);
    w.set_xlm(0_2450000);
    let q = r.guard(&w).quote(&r.account);
    let fee = q.max_fee + 1;
    env.set_auths(&oz_rescue_entries(&w, &r, &keeper, &req(env, REPAY, &w.usdc, q.amount), q.amount, fee));
    lift_budget(env);
    assert_eq!(r.guard(&w).try_rescue(&r.account, &keeper, &q.amount, &fee).err(), Some(Ok(GuardError::FeeAboveBound)));
    assert!(RescueDelegateClient::new(env, &r.delegate).get_arm(&r.account).is_none());
    assert_eq!(w.usdc_balance(&keeper), 0);
    // At the bound itself it goes through.
    env.set_auths(&oz_rescue_entries(&w, &r, &keeper, &req(env, REPAY, &w.usdc, q.amount), q.amount, q.max_fee));
    lift_budget(env);
    r.guard(&w).rescue(&r.account, &keeper, &q.amount, &q.max_fee);
    assert_eq!(w.usdc_balance(&keeper), q.max_fee);
}

#[test]
fn oz_owner_pause_stops_rescues_until_resumed() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let keeper = Address::generate(env);
    let a = &r.account;
    let set_paused = |p: bool| invocation(env, &r.policy, "set_paused", std::vec![sc(env, a.clone()), sc(env, p)], std::vec![]);

    // Nobody but the owner can pause: not through a Parachute rule, not through the owner rule unsigned.
    env.set_auths(&[keeper_entry(&w, a, &[POOL_RULE], set_paused(true))]);
    let (res, ev) = expect_fail(env, "pause via pool rule", || r.policy(&w).try_set_paused(a, &true));
    assert!(res.is_err());
    assert_code(&ev, OZ_UNVALIDATED_CONTEXT, "pause via pool rule");
    env.set_auths(&[keeper_entry(&w, a, &[OWNER_RULE], set_paused(true))]);
    let (res, ev) = expect_fail(env, "pause via owner rule, unsigned", || r.policy(&w).try_set_paused(a, &true));
    assert!(res.is_err());
    assert_code(&ev, OZ_UNVALIDATED_CONTEXT, "pause via owner rule, unsigned");
    // A key that is not the owner's.
    let stranger = SigningKey::from_bytes(&[7u8; 32]);
    env.set_auths(&owner_entries(&w, &r, &stranger, &[OWNER_RULE], set_paused(true)));
    assert!(r.policy(&w).try_set_paused(a, &true).is_err());
    assert!(!r.policy(&w).paused(a));

    // The owner pauses.
    env.set_auths(&owner_entries(&w, &r, &r.owner_key, &[OWNER_RULE], set_paused(true)));
    r.policy(&w).set_paused(a, &true);
    assert!(r.policy(&w).paused(a));

    w.set_xlm(0_2450000);
    let q = r.guard(&w).quote(a);
    env.set_auths(&oz_rescue_entries(&w, &r, &keeper, &req(env, REPAY, &w.usdc, q.amount), q.amount, q.suggested_fee));
    lift_budget(env);
    let (res, ev) = expect_fail(env, "rescue while paused", || r.guard(&w).try_rescue(a, &keeper, &q.amount, &q.suggested_fee));
    assert!(res.is_err());
    assert_code(&ev, PAUSED, "rescue while paused");
    assert_eq!(w.usdc_balance(&keeper), 0);

    // The owner resumes; the next ledger's rescue goes through.
    env.set_auths(&owner_entries(&w, &r, &r.owner_key, &[OWNER_RULE], set_paused(false)));
    r.policy(&w).set_paused(a, &false);
    assert!(!r.policy(&w).paused(a));
    next_ledger(&w);
    let (_, fee, report) = rescue(&w, &r, &keeper);
    assert!(report.hf_after >= TRIGGER);
    assert_eq!(w.usdc_balance(&keeper), fee);
}

#[test]
fn oz_owner_rule_still_needs_the_owner_signature() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let a = &r.account;
    let to = Address::generate(env);
    let usdc = TokenClient::new(env, &w.usdc);

    // No signature.
    env.set_auths(&[keeper_entry(&w, a, &[OWNER_RULE], transfer_invocation(&w, a, &to, S7))]);
    let (res, ev) = expect_fail(env, "owner rule unsigned", || usdc.try_transfer(a, &to, &S7));
    assert!(res.is_err());
    assert_code(&ev, OZ_UNVALIDATED_CONTEXT, "owner rule unsigned");
    // Signed by another key.
    let stranger = SigningKey::from_bytes(&[7u8; 32]);
    env.set_auths(&owner_entries(&w, &r, &stranger, &[OWNER_RULE], transfer_invocation(&w, a, &to, S7)));
    assert!(usdc.try_transfer(a, &to, &S7).is_err());
    // The owner's signature does not carry over to the debt rule: the owner is not one of its
    // signers (storage.rs:629-689 `do_check_auth`, UnauthorizedSigner 3016).
    env.set_auths(&owner_entries(&w, &r, &r.owner_key, &[DEBT_RULE], transfer_invocation(&w, a, &to, S7)));
    let (res, ev) = expect_fail(env, "owner via debt rule", || usdc.try_transfer(a, &to, &S7));
    assert!(res.is_err());
    assert_code(&ev, OZ_UNAUTHORIZED_SIGNER, "owner via debt rule");
    assert_eq!(w.usdc_balance(&to), 0);
    // The owner's signature on the owner rule works as before the policy.
    env.set_auths(&owner_entries(&w, &r, &r.owner_key, &[OWNER_RULE], transfer_invocation(&w, a, &to, S7)));
    usdc.transfer(a, &to, &S7);
    assert_eq!(w.usdc_balance(&to), S7);
}

#[test]
fn oz_install_rules_and_removal() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let keeper = Address::generate(env);
    let a = &r.account;
    env.mock_all_auths();
    let acct = r.oz(&w);
    let name = String::from_str(env, "x");
    // A Default rule cannot carry the policy.
    let got = acct.try_add_context_rule(&oz::ContextRuleType::Default, &name, &None, &vec![env, oz::Signer::Delegated(r.owner.clone())], &policies(env, &r.policy));
    println!("[install on Default] {got:?}");
    assert!(got.is_err());
    assert!(diag_lines(env).iter().any(|e| e.contains(&std::format!("Error(Contract, #{WRONG_RULE_TYPE})"))));
    // Nor a rule for another contract.
    let got = acct.try_add_context_rule(&oz::ContextRuleType::CallContract(w.xlm.clone()), &name, &None, &vec![env], &policies(env, &r.policy));
    assert!(got.is_err());
    assert!(diag_lines(env).iter().any(|e| e.contains(&std::format!("Error(Contract, #{WRONG_RULE_TYPE})"))));
    // Nor a second rule for the pool.
    let got = acct.try_add_context_rule(&oz::ContextRuleType::CallContract(w.pool.clone()), &name, &None, &vec![env], &policies(env, &r.policy));
    assert!(got.is_err());
    assert!(diag_lines(env).iter().any(|e| e.contains(&std::format!("Error(Contract, #{ALREADY_INSTALLED})"))));

    // Removing the pool rule uninstalls the policy from it.
    acct.remove_context_rule(&POOL_RULE);
    assert!(r.policy(&w).try_rules(a).is_err());
    assert_eq!(r.policy(&w).account_state(a).unwrap().pool_rule, None);
    env.set_auths(&[]);
    w.set_xlm(0_2450000);
    let q = r.guard(&w).quote(a);
    env.set_auths(&oz_rescue_entries(&w, &r, &keeper, &req(env, REPAY, &w.usdc, q.amount), q.amount, q.suggested_fee));
    lift_budget(env);
    let (res, ev) = expect_fail(env, "rescue after removing the pool rule", || r.guard(&w).try_rescue(a, &keeper, &q.amount, &q.suggested_fee));
    assert!(res.is_err());
    assert_code(&ev, OZ_CONTEXT_RULE_NOT_FOUND, "rescue after removing the pool rule");
    // Through the debt rule alone, a pool call is not installed.
    let reqs = req(env, REPAY, &w.usdc, q.amount);
    env.set_auths(&[keeper_entry(&w, a, &[DEBT_RULE, DEBT_RULE], submit_invocation(&w, a, a, a, &reqs, Some((&w.usdc, q.amount))))]);
    let (res, ev) = expect_fail(env, "pool call via the debt rule", || w.pool().try_submit(a, a, a, &reqs));
    assert!(res.is_err());
    assert_code(&ev, OZ_UNVALIDATED_CONTEXT, "pool call via the debt rule");

    // A new pool rule gets a new id; rules() follows it and the rescue works with it.
    env.mock_all_auths();
    let r3 = acct.add_context_rule(&oz::ContextRuleType::CallContract(w.pool.clone()), &String::from_str(env, "parachute pool"), &None, &vec![env], &policies(env, &r.policy));
    assert_eq!(r.policy(&w).rules(a), policy::RuleIds { pool: r3.id, debt: DEBT_RULE });
    env.set_auths(&[]);
    let mut v = std::vec![keeper_entry(&w, a, &[r3.id, DEBT_RULE], submit_invocation(&w, a, a, a, &reqs, Some((&w.usdc, q.amount))))];
    v.push(keeper_entry(&w, a, &[DEBT_RULE], fee_invocation(&w, a, &keeper, q.suggested_fee)));
    env.set_auths(&v);
    lift_budget(env);
    let report = r.guard(&w).rescue(a, &keeper, &q.amount, &q.suggested_fee);
    assert!(report.hf_after >= TRIGGER);

    // Removing both rules removes the account's entry.
    env.mock_all_auths();
    acct.remove_context_rule(&r3.id);
    acct.remove_context_rule(&DEBT_RULE);
    assert_eq!(r.policy(&w).account_state(a), None);
    assert!(!r.policy(&w).paused(a));
    assert_eq!(r.policy(&w).try_rules(a).err(), Some(Ok(policy::PolicyError::NotInstalled)));
    assert_eq!(policy::PolicyError::NotInstalled as u32, NOT_INSTALLED);
}

#[test]
fn oz_keep_alive_extends_every_entry_it_owns_and_the_account_instance() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let a = &r.account;
    let instance_ttl = |c: &Address| env.as_contract(c, || env.storage().instance().get_ttl());
    // An OZ account with no Parachute rules: still at the TTL it was deployed with.
    let bare = env.register(oz::WASM, (vec![env, oz::Signer::Delegated(r.owner.clone())], Map::<Address, Val>::new(env)));
    let before = instance_ttl(&bare);
    println!("[keep_alive] bare account instance TTL before {before}");
    assert!(before < TTL_EXTEND_TO);
    r.policy(&w).keep_alive(&bare); // no auth needed
    assert_eq!(instance_ttl(&bare), TTL_EXTEND_TO);
    r.policy(&w).keep_alive(a);
    assert_eq!(instance_ttl(a), TTL_EXTEND_TO);
    assert_eq!(instance_ttl(&r.policy), TTL_EXTEND_TO);
    let entry_ttl = env.as_contract(&r.policy, || env.storage().persistent().get_ttl(&PolicyKey::Account(a.clone())));
    assert_eq!(entry_ttl, TTL_EXTEND_TO);
    let _ = (PolicyKey::Config, PolicyKey::Use(a.clone()));
}

/// Review finding 2: installing the policy gives the account's instance the full TTL at once, not the
/// network minimum it was deployed with.
#[test]
fn oz_install_gives_the_account_instance_the_full_ttl() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    env.mock_all_auths();
    let instance_ttl = |c: &Address| env.as_contract(c, || env.storage().instance().get_ttl());
    let fresh = env.register(oz::WASM, (vec![env, oz::Signer::Delegated(r.owner.clone())], Map::<Address, Val>::new(env)));
    let before = instance_ttl(&fresh);
    println!("[install] fresh account instance TTL before {before}");
    assert!(before < TTL_EXTEND_TO);
    oz::Client::new(env, &fresh).add_context_rule(
        &oz::ContextRuleType::CallContract(w.pool.clone()),
        &String::from_str(env, "parachute pool"),
        &None,
        &vec![env],
        &policies(env, &r.policy),
    );
    assert_eq!(instance_ttl(&fresh), TTL_EXTEND_TO);
    let entry_ttl = env.as_contract(&r.policy, || env.storage().persistent().get_ttl(&PolicyKey::Account(fresh.clone())));
    assert_eq!(entry_ttl, TTL_EXTEND_TO);
    // The rig's account, installed the same way, too.
    assert_eq!(instance_ttl(&r.account), TTL_EXTEND_TO);
}

/// Review finding 3: removing both Parachute rules and adding them again does not lift the owner's
/// pause; only set_paused(false) does.
#[test]
fn oz_pause_survives_removing_and_adding_the_rules() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let keeper = Address::generate(env);
    let a = &r.account;
    let set_paused = |p: bool| invocation(env, &r.policy, "set_paused", std::vec![sc(env, a.clone()), sc(env, p)], std::vec![]);
    env.set_auths(&owner_entries(&w, &r, &r.owner_key, &[OWNER_RULE], set_paused(true)));
    r.policy(&w).set_paused(a, &true);

    env.mock_all_auths();
    let acct = r.oz(&w);
    acct.remove_context_rule(&POOL_RULE);
    acct.remove_context_rule(&DEBT_RULE);
    assert!(r.policy(&w).paused(a), "still paused with no rules");
    assert_eq!(r.policy(&w).account_state(a), Some(policy::AccountState { pool_rule: None, debt_rule: None, paused: true }));
    assert_eq!(r.policy(&w).try_rules(a).err(), Some(Ok(policy::PolicyError::NotInstalled)));
    let add = |target: &Address, name: &str| {
        acct.add_context_rule(&oz::ContextRuleType::CallContract(target.clone()), &String::from_str(env, name), &None, &vec![env], &policies(env, &r.policy)).id
    };
    let (pool_rule, debt_rule) = (add(&w.pool, "parachute pool"), add(&w.usdc, "parachute debt"));
    assert_eq!(r.policy(&w).rules(a), policy::RuleIds { pool: pool_rule, debt: debt_rule });
    assert!(r.policy(&w).paused(a), "still paused after the rules are back");

    env.set_auths(&[]);
    w.set_xlm(0_2450000);
    let q = r.guard(&w).quote(a);
    let reqs = req(env, REPAY, &w.usdc, q.amount);
    let entries = std::vec![
        keeper_entry(&w, a, &[pool_rule, debt_rule], submit_invocation(&w, a, a, a, &reqs, Some((&w.usdc, q.amount)))),
        keeper_entry(&w, a, &[debt_rule], fee_invocation(&w, a, &keeper, q.suggested_fee)),
    ];
    env.set_auths(&entries);
    lift_budget(env);
    let (res, ev) = expect_fail(env, "rescue, paused, rules re-added", || r.guard(&w).try_rescue(a, &keeper, &q.amount, &q.suggested_fee));
    assert!(res.is_err());
    assert_code(&ev, PAUSED, "rescue, paused, rules re-added");

    // The owner resumes: the rescue goes through.
    env.set_auths(&owner_entries(&w, &r, &r.owner_key, &[OWNER_RULE], set_paused(false)));
    r.policy(&w).set_paused(a, &false);
    next_ledger(&w);
    let q = r.guard(&w).quote(a);
    let reqs = req(env, REPAY, &w.usdc, q.amount);
    env.set_auths(&[
        keeper_entry(&w, a, &[pool_rule, debt_rule], submit_invocation(&w, a, a, a, &reqs, Some((&w.usdc, q.amount)))),
        keeper_entry(&w, a, &[debt_rule], fee_invocation(&w, a, &keeper, q.suggested_fee)),
    ]);
    lift_budget(env);
    let report = r.guard(&w).rescue(a, &keeper, &q.amount, &q.suggested_fee);
    assert!(report.hf_after >= TRIGGER);

    // Unpaused with no rules: the entry goes away.
    env.mock_all_auths();
    acct.remove_context_rule(&pool_rule);
    acct.remove_context_rule(&debt_rule);
    assert_eq!(r.policy(&w).account_state(a), None);
}

// ---------- /break (packages/core/src/attacks.ts): the OZ attacks the page simulates live ----------

/// An OZ account entry naming `signer` as a Delegated signer it brings along, with `ids`.
fn stranger_entry(w: &World, account: &Address, signer: &Address, ids: &[u32], root: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
    let (nonce, exp) = (w.next_nonce(), w.env.ledger().sequence() + 100);
    v2_entry(account, nonce, exp, payload(&w.env, &[signer], ids), root)
}

/// Attacks 9b, 10, 11a, 11b and 11c: the wrong rule for the call, a signer of the attacker's own,
/// and changing the account or its pause through a Parachute rule. OZ refuses each before any
/// policy runs.
#[test]
fn oz_break_rules_and_signers() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let attacker = Address::generate(env);
    let a = &r.account;
    let bal = w.usdc_balance(a);

    // 9b. The debt rule named for pool.submit (and for its pull).
    let reqs = req(env, REPAY, &w.usdc, S7);
    env.set_auths(&[keeper_entry(&w, a, &[DEBT_RULE, DEBT_RULE], submit_invocation(&w, a, a, a, &reqs, Some((&w.usdc, S7))))]);
    let (res, ev) = expect_fail(env, "9b debt rule for submit", || w.pool().try_submit(a, a, a, &reqs));
    assert!(res.is_err());
    assert_code(&ev, OZ_UNVALIDATED_CONTEXT, "9b debt rule for submit");

    // 10. The attacker as a Delegated signer of the debt rule.
    env.set_auths(&[stranger_entry(&w, a, &attacker, &[DEBT_RULE], transfer_invocation(&w, a, &attacker, S7))]);
    let (res, ev) = expect_fail(env, "10 own signer", || TokenClient::new(env, &w.usdc).try_transfer(a, &attacker, &S7));
    assert!(res.is_err());
    assert_code(&ev, OZ_UNAUTHORIZED_SIGNER, "10 own signer");

    // 11a. remove_context_rule(pool rule) through the pool rule.
    env.set_auths(&[keeper_entry(&w, a, &[POOL_RULE], invocation(env, a, "remove_context_rule", std::vec![sc(env, POOL_RULE)], std::vec![]))]);
    let (res, ev) = expect_fail(env, "11a remove rule", || r.oz(&w).try_remove_context_rule(&POOL_RULE));
    assert!(res.is_err());
    assert_code(&ev, OZ_UNVALIDATED_CONTEXT, "11a remove rule");

    // 11b. upgrade(attacker's wasm) through the pool rule.
    let hash = BytesN::from_array(env, &[7u8; 32]);
    env.set_auths(&[keeper_entry(&w, a, &[POOL_RULE], invocation(env, a, "upgrade", std::vec![sc(env, hash.clone()), sc(env, attacker.clone())], std::vec![]))]);
    let (res, ev) = expect_fail(env, "11b upgrade", || r.oz(&w).try_upgrade(&hash, &attacker));
    assert!(res.is_err());
    assert_code(&ev, OZ_UNVALIDATED_CONTEXT, "11b upgrade");

    // 11c. The owner paused; the attacker resumes through the pool rule.
    let set_paused = |p: bool| invocation(env, &r.policy, "set_paused", std::vec![sc(env, a.clone()), sc(env, p)], std::vec![]);
    env.set_auths(&owner_entries(&w, &r, &r.owner_key, &[OWNER_RULE], set_paused(true)));
    r.policy(&w).set_paused(a, &true);
    env.set_auths(&[keeper_entry(&w, a, &[POOL_RULE], set_paused(false))]);
    let (res, ev) = expect_fail(env, "11c resume via pool rule", || r.policy(&w).try_set_paused(a, &false));
    assert!(res.is_err());
    assert_code(&ev, OZ_UNVALIDATED_CONTEXT, "11c resume via pool rule");
    assert!(r.policy(&w).paused(a));

    assert_eq!(r.policy(&w).rules(a), policy::RuleIds { pool: POOL_RULE, debt: DEBT_RULE });
    assert_eq!(w.usdc_balance(a), bal);
}

/// Attack 12b: a Borrow next to a Repay through the pool rule, no rescue running: the policy reads
/// the arm first.
#[test]
fn oz_break_borrow_with_no_arm() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let a = &r.account;
    let mut reqs = req(env, REPAY, &w.usdc, S7);
    reqs.push_back(pool::Request { request_type: BORROW, address: w.usdc.clone(), amount: 100 * S7 });
    env.set_auths(&[keeper_entry(&w, a, &[POOL_RULE, DEBT_RULE], submit_invocation(&w, a, a, a, &reqs, Some((&w.usdc, S7))))]);
    let (res, ev) = expect_fail(env, "12b borrow, no arm", || w.pool().try_submit(a, a, a, &reqs));
    assert!(res.is_err());
    assert_code(&ev, NOT_ARMED, "12b borrow, no arm");
}

/// The next walls of 12a and 12b: with an unused arm (mocking only the guard's auth of `arm`; the
/// real guard never leaves one behind), a Borrow is WrongRequestType (706) and, after the repay,
/// a fee to anyone but the armed keeper is WrongFeeRecipient (715).
#[test]
fn oz_break_inside_an_arm() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let keeper = Address::generate(env);
    let attacker = Address::generate(env);
    let a = &r.account;
    let usdc = TokenClient::new(env, &w.usdc);
    let (armed, armed_fee) = (100 * S7, S7);
    env.mock_auths(&[MockAuth {
        address: &r.guard,
        invoke: &MockAuthInvoke { contract: &r.delegate, fn_name: "arm", args: (a.clone(), armed, armed_fee, keeper.clone()).into_val(env), sub_invokes: &[] },
    }]);
    RescueDelegateClient::new(env, &r.delegate).arm(a, &armed, &armed_fee, &keeper);

    // A Borrow next to the repay.
    let mut borrow = req(env, REPAY, &w.usdc, S7);
    borrow.push_back(pool::Request { request_type: BORROW, address: w.usdc.clone(), amount: 100 * S7 });
    env.set_auths(&[keeper_entry(&w, a, &[POOL_RULE, DEBT_RULE], submit_invocation(&w, a, a, a, &borrow, Some((&w.usdc, S7))))]);
    let (res, ev) = expect_fail(env, "borrow inside the arm", || w.pool().try_submit(a, a, a, &borrow));
    assert!(res.is_err());
    assert_code(&ev, WRONG_REQUEST_TYPE, "borrow inside the arm");

    // The armed repay goes through; then the fee to the attacker.
    let repay = req(env, REPAY, &w.usdc, 10 * S7);
    env.set_auths(&[keeper_entry(&w, a, &[POOL_RULE, DEBT_RULE], submit_invocation(&w, a, a, a, &repay, Some((&w.usdc, 10 * S7))))]);
    lift_budget(env);
    w.pool().submit(a, a, a, &repay);
    env.set_auths(&[keeper_entry(&w, a, &[DEBT_RULE], transfer_invocation(&w, a, &attacker, armed_fee))]);
    let (res, ev) = expect_fail(env, "fee to attacker inside the arm", || usdc.try_transfer(a, &attacker, &armed_fee));
    assert!(res.is_err());
    assert_code(&ev, WRONG_FEE_RECIPIENT, "fee to attacker inside the arm");
    assert_eq!(w.usdc_balance(&attacker), 0);
}

/// Attack 12c when the arm has expired (temporary storage, ARM_TTL 100 ledgers): the replayed repay
/// finds no arm.
#[test]
fn oz_break_replay_after_the_arm_expired() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let keeper = Address::generate(env);
    let a = &r.account;
    w.set_xlm(0_2450000);
    let (amount, _, _) = rescue(&w, &r, &keeper);
    env.ledger().with_mut(|l| {
        l.sequence_number += 101;
        l.timestamp += 505;
    });
    w.restamp_prices(0_2450000);
    assert!(RescueDelegateClient::new(env, &r.delegate).get_arm(a).is_none());
    let reqs = req(env, REPAY, &w.usdc, amount);
    env.set_auths(&[keeper_entry(&w, a, &[POOL_RULE, DEBT_RULE], submit_invocation(&w, a, a, a, &reqs, Some((&w.usdc, amount))))]);
    let (res, ev) = expect_fail(env, "12c replay, arm expired", || w.pool().try_submit(a, a, a, &reqs));
    assert!(res.is_err());
    assert_code(&ev, NOT_ARMED, "12c replay, arm expired");
}

/// Attack 13 as the page sends it: a keeper's rescue of a paused OZ account at fee 0 (the attacker's
/// key holds no PUSD trustline for a fee), refused by the policy's pause.
#[test]
fn oz_break_rescue_of_a_paused_account() {
    let w = blend_world();
    let env = &w.env;
    let r = oz_rig(&w);
    let keeper = Address::generate(env);
    let a = &r.account;
    let set_paused = invocation(env, &r.policy, "set_paused", std::vec![sc(env, a.clone()), sc(env, true)], std::vec![]);
    env.set_auths(&owner_entries(&w, &r, &r.owner_key, &[OWNER_RULE], set_paused));
    r.policy(&w).set_paused(a, &true);
    w.set_xlm(0_2450000);
    let q = r.guard(&w).quote(a);
    env.set_auths(&oz_rescue_entries(&w, &r, &keeper, &req(env, REPAY, &w.usdc, q.amount), q.amount, 0));
    lift_budget(env);
    let (res, ev) = expect_fail(env, "13 rescue while paused, fee 0", || r.guard(&w).try_rescue(a, &keeper, &q.amount, &0));
    assert!(res.is_err());
    assert_code(&ev, PAUSED, "13 rescue while paused, fee 0");
    assert!(r.policy(&w).paused(a));
}
