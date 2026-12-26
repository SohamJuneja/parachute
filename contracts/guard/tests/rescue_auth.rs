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

mod common;

use common::*;
use ed25519_dalek::SigningKey;
use guard::{Guard, GuardClient, GuardError};
use rescue_delegate::{RescueDelegate, RescueDelegateClient};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl,
    crypto::Hash,
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env, IntoVal, Symbol, Vec,
};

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
    use super::common::pool;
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
    let small = req(env, REPAY, &w.usdc, S7);
    let root = submit_invocation(&w, &account, &account, &account, &small, Some((&w.usdc, S7)));
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (res, ev) = expect_fail(env, "7 consumed arm", || w.pool().try_submit(&account, &account, &account, &small));
    assert!(res.is_err());
    assert_code(&ev, 203, "7 consumed arm");
    env.set_auths(&[]);
    assert_eq!(guard.try_rescue(&account, &keeper, &S7, &0).err(), Some(Ok(GuardError::HfAboveTrigger)));

    // An outstanding, unused arm, simulated by mocking only the guard's auth of
    // `arm` (the real guard never leaves one behind).
    let armed = 100 * S7;
    let armed_fee = S7;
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
    let attacker_owner = key_owner(env, &attacker_key);
    let attacker = env.register(account::Account, (attacker_owner, Some(delegate_id.clone())));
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

    // H2: the attacker authorizes its own spender part with its owner key;
    // only the victim's `from` part goes through the delegate.
    let mut h2 = owner_entries(&w, &attacker, &attacker_key, with_pull);
    h2.push(delegated_entry(&w, &account, &[&delegate_id], no_pull));
    env.set_auths(&h2);
    let (res, ev) = expect_fail(env, "H2 hostile, attacker signed", || w.pool().try_submit(&account, &attacker, &attacker, &hostile));
    assert!(res.is_err());
    assert_code(&ev, 206, "H2 hostile, attacker signed");
    print_failed_account(&ev, "H2", &account, &attacker);

    // Every refusal rolled back: the victim's arm is untouched.
    let arm = delegate.get_arm(&account).unwrap();
    assert!(!arm.repay_used && !arm.fee_used);

    // 9. The owner's own submit still works.
    let pos_before = w.pool().get_positions(&account).collateral.get(0).unwrap();
    let more = req(env, SUPPLY_COLLATERAL, &w.xlm, 500 * S7);
    let root = submit_invocation(&w, &account, &account, &account, &more, Some((&w.xlm, 500 * S7)));
    env.set_auths(&owner_entries(&w, &account, &r.owner_key, root));
    w.pool().submit(&account, &account, &account, &more);
    let pos_after = w.pool().get_positions(&account).collateral.get(0).unwrap();
    println!("[9 owner] XLM collateral bTokens {} -> {}", fmt7(pos_before), fmt7(pos_after));
    assert_eq!(pos_after - pos_before, 500 * S7);

    // 9b. Wrong key refused (enforcing mode is really on).
    let wrong = SigningKey::from_bytes(&[9u8; 32]);
    let root = submit_invocation(&w, &account, &account, &account, &more, Some((&w.xlm, 500 * S7)));
    env.set_auths(&owner_entries(&w, &account, &wrong, root));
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
    use super::common::pool::{PoolConfig, Positions, Reserve};
    use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, Vec};
    #[contracttype]
    enum K {
        Pos,
        List,
        Res(Address),
        Oracle,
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
        /// The guard's constructor reads the oracle from here (Blend's get_config).
        pub fn set_oracle(e: Env, oracle: Address) {
            e.storage().instance().set(&K::Oracle, &oracle);
        }
        pub fn get_config(e: Env) -> PoolConfig {
            let oracle: Address = e.storage().instance().get(&K::Oracle).unwrap();
            PoolConfig { bstop_rate: 0_1000000, max_positions: 4, min_collateral: 1_0000000, oracle, status: 0 }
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
    oc.set_assets(&soroban_sdk::vec![&env, xlm.clone(), usdc.clone()]);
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

    mock_pool::MockPoolClient::new(&env, &pool_id).set_oracle(&oracle);
    let guard_id = env.register(Guard, (pool_id.clone(), usdc.clone(), Address::generate(&env)));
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
    let owner = key_owner(env, &SigningKey::from_bytes(&[42u8; 32]));

    let merged_id = env.register(merged::MergedGuard, (w.pool.clone(), w.usdc.clone()));
    let account = env.register(account::Account, (owner, Some(merged_id.clone())));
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
/// UnknownDelegate (102), while the owner's own authorization still works.
#[test]
fn twin_without_delegate_refuses_delegated_auth() {
    let w = blend_world();
    let r = rig(&w);
    let env = &w.env;
    let twin_key = SigningKey::from_bytes(&[7u8; 32]);
    let twin_owner = key_owner(env, &twin_key);
    let twin = env.register(account::Account, (twin_owner, None::<Address>));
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
    env.set_auths(&owner_entries(&w, &twin, &twin_key, root));
    w.pool().submit(&twin, &twin, &twin, &reqs);
    let after = w.pool().get_positions(&twin).liabilities.get(1).unwrap();
    println!("twin owner repay: d_tokens {} -> {}", before, after);
    assert!(after < before);
}

// ---------- pause (contracts/account set_paused) ----------

fn set_paused(w: &World, r: &Rig, paused: bool) {
    let root = invocation(&w.env, &r.account, "set_paused", std::vec![sc(&w.env, paused)], std::vec![]);
    w.env.set_auths(&owner_entries(w, &r.account, &r.owner_key, root));
    account::AccountClient::new(&w.env, &r.account).set_paused(&paused);
}

/// The owner pauses: a keeper's rescue is refused with AccountError::Paused
/// (103) and nothing moves. After resume the same rescue lands.
#[test]
fn paused_account_refuses_rescue_until_resumed() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(0_2450000);

    set_paused(&w, &r, true);
    assert!(account::AccountClient::new(env, &r.account).paused());
    let q = guard.quote(&r.account);
    let before = w.usdc_balance(&r.account);
    env.set_auths(&rescue_entries(&w, &r, &keeper, q.amount, q.suggested_fee));
    let (res, ev) = expect_fail(env, "rescue while paused", || guard.try_rescue(&r.account, &keeper, &q.amount, &q.suggested_fee));
    assert!(res.is_err());
    assert_code(&ev, 103, "rescue while paused");
    assert_eq!(w.usdc_balance(&r.account), before);

    set_paused(&w, &r, false);
    let q = guard.quote(&r.account);
    env.set_auths(&rescue_entries(&w, &r, &keeper, q.amount, q.suggested_fee));
    let report = guard.rescue(&r.account, &keeper, &q.amount, &q.suggested_fee);
    println!("[resumed] repaid {} fee {} HF {} -> {}", fmt7(report.repaid), fmt7(report.fee), fmt7(report.hf_before), fmt7(report.hf_after));
    assert!(report.hf_after > report.hf_before);
    assert_eq!(TokenClient::new(env, &w.usdc).balance(&keeper), q.suggested_fee);
}

/// A keeper cannot unpause (or pause) an account through the rescue delegate:
/// the delegate approves only pool.submit and the fee transfer (205 WrongRoot).
#[test]
fn rescue_delegate_cannot_toggle_pause() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    set_paused(&w, &r, true);
    for paused in [false, true] {
        let root = invocation(env, &r.account, "set_paused", std::vec![sc(env, paused)], std::vec![]);
        env.set_auths(&[delegated_entry(&w, &r.account, &[&r.delegate], root)]);
        let label = std::format!("delegate set_paused({paused})");
        let (res, ev) = expect_fail(env, &label, || account::AccountClient::new(env, &r.account).try_set_paused(&paused));
        assert!(res.is_err());
        // Paused accounts refuse delegation before the delegate is even asked.
        assert_code(&ev, 103, &label);
    }
    set_paused(&w, &r, false);
    let root = invocation(env, &r.account, "set_paused", std::vec![sc(env, true)], std::vec![]);
    env.set_auths(&[delegated_entry(&w, &r.account, &[&r.delegate], root)]);
    let (res, ev) = expect_fail(env, "delegate set_paused(true) on a live account", || account::AccountClient::new(env, &r.account).try_set_paused(&true));
    assert!(res.is_err());
    assert_code(&ev, 205, "delegate set_paused(true) on a live account");
    assert!(!account::AccountClient::new(env, &r.account).paused());
}

// ---------- stress model, replayed on the contracts ----------

/// packages/core/src/stress.test.ts pins these numbers for the demo loan from the
/// TypeScript stress model. Here the guard and the Blend v2 pool wasm produce them:
/// at each pinned price the guard says HF is below the trigger (and not one stroop
/// higher), quotes the pinned amount and fee, the keeper's amount rule picks the
/// pinned amount, and the rescue lands with the pinned HF and reserve. The third
/// rescue spends the whole reserve, so the guard has nothing left to quote.
/// Auth is mocked here; the tests above cover it.
#[test]
fn stress_model_matches_guard_and_blend() {
    let w = blend_world();
    let env = &w.env;
    env.mock_all_auths();
    let guard_id = Address::generate(env);
    let delegate = env.register(RescueDelegate, (guard_id.clone(), w.pool.clone(), w.usdc.clone()));
    env.register_at(&guard_id, Guard, (w.pool.clone(), w.usdc.clone(), delegate.clone()));
    let account = env.register(account::Account, (Address::generate(env), Some(delegate)));
    open_position(&w, &account);
    let guard = GuardClient::new(env, &guard_id);
    guard.register(&account, &TRIGGER, &TARGET, &CAP);
    let keeper = Address::generate(env);
    // The account's repay is authorized below the guard's root call.
    env.mock_all_auths_allowing_non_root_auth();
    // No ledger time passes, so the rates are still 1.0 (pool/src/pool/config.rs:138-139), as DEMO_MARKET assumes.
    assert_eq!(w.pool().get_reserve(&w.xlm).data.b_rate, 1_000_000_000_000);
    assert_eq!(w.pool().get_reserve(&w.usdc).data.d_rate, 1_000_000_000_000);

    // Without Parachute: the same loan, no delegate. Blend refuses at $0.2400000 and accepts at $0.2399999.
    let twin = env.register(account::Account, (Address::generate(env), None::<Address>));
    open_position(&w, &twin);
    env.mock_all_auths_allowing_non_root_auth();
    let liquidate = |user: &Address, price: i128| -> Option<u32> {
        w.set_xlm(price);
        (1..=100u32).find(|&pct| w.pool().try_new_auction(&0, user, &vec![env, w.usdc.clone()], &vec![env, w.xlm.clone()], &pct).is_ok())
    };
    assert_eq!(liquidate(&twin, 2_400_000), None, "twin: no liquidation at $0.24");
    let pct = liquidate(&twin, 2_399_999).expect("twin: Blend accepts a liquidation at $0.2399999");
    println!("[stress] without Parachute, Blend liquidation first possible at $0.2399999 (auction at {pct}%)");

    // (price, hf_before, hf_after, fee_bps, quoted amount, amount sent, fee, reserve_after)
    // The keeper sends the need, or when the cap or the reserve stops short of
    // it, exactly the most the guard accepts (packages/core/src/rescuer.ts prepare).
    type Pin = (i128, i128, i128, i128, i128, i128, i128, i128);
    let rescues: [Pin; 3] = [
        (2_519_999, 10_499_995, 11_500_000, 25, 1_486_962_719, 1_486_962_719, 3_345_665, 2_509_691_616),
        (2_300_868, 10_499_997, 11_500_000, 25, 1_357_659_457, 1_357_659_457, 3_054_733, 1_148_977_426),
        (2_100_792, 10_499_997, 11_418_236, 25, 1_146_112_145, 1_146_398_674, 2_578_752, 0),
    ];
    for (n, &(price, hf_before, hf_after, bps, quoted, amount, fee, reserve_after)) in rescues.iter().enumerate() {
        w.set_xlm(price + 1);
        assert!(guard.health(&account) >= TRIGGER, "rescue {}: one stroop above ${} is not below the trigger", n + 1, fmt7(price));
        w.set_xlm(price);
        let q = guard.quote(&account);
        assert_eq!((q.hf, q.fee_bps, q.amount, q.suggested_fee), (hf_before, bps, quoted, fee), "rescue {} quote", n + 1);
        let send = if q.needed_amount > q.amount {
            let bound = q.needed_amount * (10_000 + guard::NEEDED_SLACK_BPS) / 10_000;
            CAP.min(w.usdc_balance(&account) - q.suggested_fee).min(bound)
        } else {
            q.needed_amount
        };
        assert_eq!(send, amount, "rescue {} amount the keeper sends", n + 1);
        let report = guard.rescue(&account, &keeper, &send, &q.suggested_fee);
        assert_eq!(report.hf_after, hf_after, "rescue {} hf_after", n + 1);
        assert_eq!(w.usdc_balance(&account), reserve_after, "rescue {} reserve", n + 1);
        println!("[stress] rescue {} at ${}: repaid {} fee {}, HF {} -> {}", n + 1, fmt7(price), fmt7(amount), fmt7(fee), fmt7(hf_before), fmt7(hf_after));
    }
    // The reserve is spent: below the trigger again, the guard has nothing to quote.
    w.set_xlm(1_900_000);
    assert!(guard.health(&account) < TRIGGER);
    assert_eq!(guard.try_quote(&account).err(), Some(Ok(GuardError::NothingToRepay)));

    // With Parachute: Blend refuses every auction at $0.1839857 and accepts one at $0.1839856.
    assert_eq!(liquidate(&account, 1_839_857), None, "no liquidation one stroop above the predicted price");
    let pct = liquidate(&account, 1_839_856).expect("Blend accepts a liquidation at the predicted price");
    println!("[stress] Blend liquidation first possible at $0.1839856 (auction at {pct}%)");
}

/// The calls the /break/ page (web/break/, packages/core/src/attacks.ts) makes
/// on testnet, here with no rescue in progress, so the delegate holds no arm:
/// - 4a: a Repay with `to` set to the attacker is refused with WrongParties
///   (206), which the delegate checks before it reads the arm;
/// - 4b: a fee transfer to the attacker is refused with NotArmed (201);
/// - 5a, 5b: a Repay with a Borrow, or with a WithdrawCollateral, is refused
///   with NotArmed (201) before the request types are looked at.
#[test]
fn break_page_calls_through_an_unarmed_delegate() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let attacker = Address::generate(env);
    assert!(RescueDelegateClient::new(env, &r.delegate).get_arm(&r.account).is_none());

    // 4a. Repay with the attacker as `to`.
    let reqs = req(env, REPAY, &w.usdc, 10 * S7);
    let root = submit_invocation(&w, &r.account, &r.account, &attacker, &reqs, Some((&w.usdc, 10 * S7)));
    env.set_auths(&[delegated_entry(&w, &r.account, &[&r.delegate], root)]);
    let (res, ev) = expect_fail(env, "4a to=attacker, no arm", || w.pool().try_submit(&r.account, &r.account, &attacker, &reqs));
    assert!(res.is_err());
    assert_code(&ev, 206, "4a to=attacker, no arm");

    // 4b. The fee transfer to the attacker.
    let fee_root = fee_invocation(&w, &r.account, &attacker, S7);
    env.set_auths(&[delegated_entry(&w, &r.account, &[&r.delegate], fee_root)]);
    let (res, ev) = expect_fail(env, "4b fee to attacker, no arm", || TokenClient::new(env, &w.usdc).try_transfer(&r.account, &attacker, &S7));
    assert!(res.is_err());
    assert_code(&ev, 201, "4b fee to attacker, no arm");

    // 5a. Repay 1 with a Borrow of 100.
    let mut reqs = req(env, REPAY, &w.usdc, S7);
    reqs.push_back(pool::Request { request_type: BORROW, address: w.usdc.clone(), amount: 100 * S7 });
    let root = submit_invocation(&w, &r.account, &r.account, &r.account, &reqs, Some((&w.usdc, S7)));
    env.set_auths(&[delegated_entry(&w, &r.account, &[&r.delegate], root)]);
    let (res, ev) = expect_fail(env, "5a repay + borrow, no arm", || w.pool().try_submit(&r.account, &r.account, &r.account, &reqs));
    assert!(res.is_err());
    assert_code(&ev, 201, "5a repay + borrow, no arm");

    // 5b. Repay 1 with a WithdrawCollateral of 100 XLM.
    let mut reqs = req(env, REPAY, &w.usdc, S7);
    reqs.push_back(pool::Request { request_type: WITHDRAW_COLLATERAL, address: w.xlm.clone(), amount: 100 * S7 });
    let root = submit_invocation(&w, &r.account, &r.account, &r.account, &reqs, Some((&w.usdc, S7)));
    env.set_auths(&[delegated_entry(&w, &r.account, &[&r.delegate], root)]);
    let (res, ev) = expect_fail(env, "5b repay + withdraw, no arm", || w.pool().try_submit(&r.account, &r.account, &r.account, &reqs));
    assert!(res.is_err());
    assert_code(&ev, 201, "5b repay + withdraw, no arm");
    assert_eq!(RescueDelegateClient::new(env, &r.delegate).get_arm(&r.account), None);
}

/// The /break/ page's replay (attack 6b) once the arm has expired: a rescue
/// lands, the arm's temporary entry (ARM_TTL 100 ledgers) runs out, and the
/// same repay sent again through the delegate is refused with NotArmed (201).
/// While the entry still exists the replay is ArmStale (202): properties.rs.
#[test]
fn replay_after_the_arm_expired_is_not_armed() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(0_2450000);
    let q = guard.quote(&r.account);
    env.set_auths(&rescue_entries(&w, &r, &keeper, q.amount, q.suggested_fee));
    guard.rescue(&r.account, &keeper, &q.amount, &q.suggested_fee);
    assert!(RescueDelegateClient::new(env, &r.delegate).get_arm(&r.account).is_some());

    env.ledger().with_mut(|l| {
        l.sequence_number += 101;
        l.timestamp += 101 * 5;
    });
    assert!(RescueDelegateClient::new(env, &r.delegate).get_arm(&r.account).is_none());
    let reqs = req(env, REPAY, &w.usdc, q.amount);
    let root = submit_invocation(&w, &r.account, &r.account, &r.account, &reqs, Some((&w.usdc, q.amount)));
    env.set_auths(&[delegated_entry(&w, &r.account, &[&r.delegate], root)]);
    let (res, ev) = expect_fail(env, "replay after the arm expired", || w.pool().try_submit(&r.account, &r.account, &r.account, &reqs));
    assert!(res.is_err());
    assert_code(&ev, 201, "replay after the arm expired");
}
