//! Item 2: rescue during a live user-liquidation auction.
//!
//! Blend v2.0.0 (blend-capital/blend-contracts-v2 @ c19abee5):
//! - pool/src/pool/actions.rs:33 `DeleteLiquidationAuction = 9`; actions.rs:267-276
//!   deletes the auction of `from` and sets `check_health`; the request's
//!   address and amount are ignored (actions.rs:268), amount must be >= 0 (140).
//! - pool/src/auctions/auction.rs:121-126 `delete_liquidation`: BadRequest (1200)
//!   if there is no auction, otherwise removes it.
//! - pool/src/pool/submit.rs:170-177: any submit that leaves `from` with a live
//!   auction panics `AuctionInProgress` (1212), so a lone Repay cannot land.
//! - pool/src/pool/submit.rs:186-195: with `check_health`, HF must be >= 1.0000100
//!   (InvalidHf, 1205) and collateral >= min_collateral (1224).
//! - pool/src/pool/pool.rs:75-81: request 9 is refused for pool status > 1 (1206).
//!
//! Auction offsets: an auction starts at block = creation ledger + 1
//! (user_liquidation_auction.rs:32) and k = current ledger - block
//! (auction.rs:214-218 scale the lot to block 200, then the bid to block 400).

#![cfg(test)]

mod common;

use common::*;
use guard::{fee, GuardClient, GuardError};
use rescue_delegate::RescueDelegateClient;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger, MockAuth, MockAuthInvoke},
    vec, Address, BytesN, IntoVal, Vec,
};

const CRASH: i128 = 0_2250000;

/// Opens a user-liquidation auction for `user` at the smallest percent Blend
/// accepts (user_liquidation_auction.rs:193-201 bound the post-liquidation HF).
fn open_auction(w: &World, user: &Address) -> pool::AuctionData {
    let env = &w.env;
    let bid = vec![env, w.usdc.clone()];
    let lot = vec![env, w.xlm.clone()];
    for pct in 1..=100u32 {
        if let Ok(Ok(a)) = w.pool().try_new_auction(&0, user, &bid, &lot, &pct) {
            println!("[auction] user liquidation opened at percent {pct}, block {}", a.block);
            return a;
        }
    }
    panic!("no valid liquidation percent");
}

/// Ledger at offset k into the auction (5 s per ledger, as on testnet).
fn go_to_k(w: &World, auction: &pool::AuctionData, k: u32) {
    w.env.ledger().with_mut(|l| {
        let target = auction.block + k;
        l.timestamp += 5 * u64::from(target - l.sequence_number);
        l.sequence_number = target;
    });
}

fn rescue_at_k(k: u32) {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(CRASH);
    let auction = open_auction(&w, &r.account);
    go_to_k(&w, &auction, k);
    assert!(w.has_auction(&r.account));

    if k == 50 {
        // Why request 9 is needed: the owner's own lone Repay is refused while
        // the auction is live (submit.rs:170-177, AuctionInProgress 1212).
        let amount = 100 * S7;
        let reqs = req(env, REPAY, &w.usdc, amount);
        let root = submit_invocation(&w, &r.account, &r.account, &r.account, &reqs, Some((&w.usdc, amount)));
        env.set_auths(&[owner_entry(&w, &r.account, &r.owner_key, root)]);
        let res = w.pool().try_submit(&r.account, &r.account, &r.account, &reqs);
        println!("[k={k}] owner lone Repay during the auction -> {:?}", res.as_ref().err());
        assert_eq!(res.err(), Some(Ok(soroban_sdk::Error::from_contract_error(1212))));
    }

    let q = guard.quote(&r.account);
    print_quote(&std::format!("k={k} quote"), &q);
    assert!(q.hf < S7, "HF is under 1.0 during a liquidation auction");
    // Fee at HF < 1.0 is the curve's max (fee.rs: MAX_FEE_BPS at hf <= HF_FLOOR).
    assert_eq!(q.fee_bps, fee::MAX_FEE_BPS);
    assert_eq!(fee::fee_bps(q.hf, TRIGGER), 200);

    let fee_amt = q.suggested_fee;
    let entries = rescue_entries_auction(&w, &r, &keeper, q.amount, fee_amt);
    env.set_auths(&entries);
    lift_budget(env);
    let report = guard.rescue(&r.account, &keeper, &q.amount, &fee_amt);
    let auths = env.auths(); // read before any other top-level call resets it
    assert_fits_mainnet(env, &std::format!("k={k} rescue"));
    let live = guard.health(&r.account);
    println!(
        "[k={k}] rescue: HF {} -> {} (live {}), repaid {}, fee_bps {}, fee {}, auction left: {}",
        fmt7(report.hf_before), fmt7(report.hf_after), fmt7(live), fmt7(report.repaid), report.fee_bps,
        fmt7(report.fee), w.has_auction(&r.account)
    );
    assert!(!w.has_auction(&r.account), "the auction is cancelled in the same submit");
    assert!(report.hf_after >= TRIGGER && live >= TRIGGER);
    assert_eq!(report.fee_bps, 200);
    assert_eq!(w.usdc_balance(&keeper), fee_amt);
    // The submit the account authorized carried exactly [Repay, Delete(account)].
    let submit_args = (r.account.clone(), r.account.clone(), r.account.clone(), auction_requests(&w, &r.account, q.amount));
    assert!(auths.iter().any(|(a, inv)| a == &r.account
        && inv.function
            == soroban_sdk::testutils::AuthorizedFunction::Contract((w.pool.clone(), soroban_sdk::Symbol::new(env, "submit"), submit_args.clone().into_val(env)))));
    let arm = RescueDelegateClient::new(env, &r.delegate).get_arm(&r.account).unwrap();
    assert!(arm.repay_used && arm.fee_used);
}

#[test]
fn rescue_cancels_auction_at_k50() {
    rescue_at_k(50);
}

#[test]
fn rescue_cancels_auction_at_k150() {
    rescue_at_k(150);
}

/// During an auction, an amount too small to reach the trigger is a typed
/// guard error, not Blend's InvalidHf (1205) from the final health check.
#[test]
fn auction_rescue_too_small_is_typed() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(CRASH);
    let a = open_auction(&w, &r.account);
    go_to_k(&w, &a, 50);
    let amount = 50 * S7;
    env.set_auths(&rescue_entries_auction(&w, &r, &keeper, amount, 0));
    let got = guard.try_rescue(&r.account, &keeper, &amount, &0);
    println!("[auction, 50 USDC] -> {:?}", got);
    assert_eq!(got.err(), Some(Ok(GuardError::RescueTooSmall)));
    assert!(w.has_auction(&r.account));
}

/// Request 9 is refused above status 1 (pool.rs:75-81); the guard says so first.
#[test]
fn auction_rescue_with_pool_on_ice_is_typed() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(CRASH);
    let a = open_auction(&w, &r.account);
    go_to_k(&w, &a, 50);
    env.mock_all_auths();
    w.pool().set_status(&2); // admin on-ice (status.rs:91-98)
    env.set_auths(&[]);
    let q = guard.quote(&r.account);
    env.set_auths(&rescue_entries_auction(&w, &r, &keeper, q.amount, 0));
    let got = guard.try_rescue(&r.account, &keeper, &q.amount, &0);
    println!("[auction, pool status 2] -> {:?}", got);
    assert_eq!(got.err(), Some(Ok(GuardError::AuctionDeleteNotAllowed)));
    assert!(w.has_auction(&r.account));
}

/// Blend's final check also needs collateral >= min_collateral (submit.rs:192);
/// raised here with the admin's update_pool, the guard refuses first.
#[test]
fn auction_rescue_below_min_collateral_is_typed() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(CRASH);
    let a = open_auction(&w, &r.account);
    go_to_k(&w, &a, 50);
    env.mock_all_auths();
    // update_pool(backstop_take_rate, max_positions, min_collateral), contract.rs:48.
    w.pool().update_pool(&0_1000000, &4, &(1_000_000 * S7));
    env.set_auths(&[]);
    let q = guard.quote(&r.account);
    env.set_auths(&rescue_entries_auction(&w, &r, &keeper, q.amount, 0));
    let got = guard.try_rescue(&r.account, &keeper, &q.amount, &0);
    println!("[auction, min_collateral 1,000,000] -> {:?}", got);
    assert_eq!(got.err(), Some(Ok(GuardError::BelowMinCollateral)));
    assert!(w.has_auction(&r.account));
}

/// Arms the delegate the way only the guard can, by mocking the guard's auth
/// of `arm` (the real guard never leaves an arm behind).
fn arm_directly(w: &World, r: &Rig, amount: i128, fee_amt: i128, keeper: &Address) {
    let env = &w.env;
    env.mock_auths(&[MockAuth {
        address: &r.guard,
        invoke: &MockAuthInvoke {
            contract: &r.delegate,
            fn_name: "arm",
            args: (r.account.clone(), amount, fee_amt, keeper.clone()).into_val(env),
            sub_invokes: &[],
        },
    }]);
    RescueDelegateClient::new(env, &r.delegate).arm(&r.account, &amount, &fee_amt, keeper);
}

fn delegated_submit_fails(w: &World, r: &Rig, label: &str, reqs: &Vec<pool::Request>, pull: i128, code: u32) {
    let env = &w.env;
    let a = &r.account;
    let transfer = if pull > 0 { Some((&w.usdc, pull)) } else { None };
    let root = submit_invocation(w, a, a, a, reqs, transfer);
    env.set_auths(&[delegated_entry(w, a, &[&r.delegate], root)]);
    let (res, ev) = expect_fail(env, label, || w.pool().try_submit(a, a, a, reqs));
    assert!(res.is_err());
    assert_code(&ev, code, label);
}

#[test]
fn delegate_refuses_malformed_request_9() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let keeper = Address::generate(env);
    w.set_xlm(CRASH);
    let a = open_auction(&w, &r.account);
    go_to_k(&w, &a, 50);
    let armed = 300 * S7;
    arm_directly(&w, &r, armed, 0, &keeper);
    let acct = r.account.clone();
    let del = |addr: &Address, amount: i128| pool::Request { request_type: DELETE_LIQUIDATION_AUCTION, address: addr.clone(), amount };
    let repay = |amount: i128| pool::Request { request_type: REPAY, address: w.usdc.clone(), amount };

    // Request 9 alone, no Repay.
    delegated_submit_fails(&w, &r, "9 without Repay", &vec![env, del(&acct, 0)], 0, 219);
    // Two request 9s next to a Repay.
    delegated_submit_fails(&w, &r, "9 twice", &vec![env, repay(armed), del(&acct, 0), del(&acct, 0)], armed, 221);
    // Request 9 with a nonzero amount.
    delegated_submit_fails(&w, &r, "9 with amount 1", &vec![env, repay(armed), del(&acct, 1)], armed, 212);

    // The arm is untouched and the auction is still live.
    let arm = RescueDelegateClient::new(env, &r.delegate).get_arm(&acct).unwrap();
    assert!(!arm.repay_used);
    assert!(w.has_auction(&acct));
}

#[test]
fn delegate_refuses_request_9_for_another_user() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let keeper = Address::generate(env);

    // A second Parachute account on the same delegate, with its own position.
    let other_key = ed25519_dalek::SigningKey::from_bytes(&[77u8; 32]);
    let other_pk = BytesN::from_array(env, &other_key.verifying_key().to_bytes());
    let other = env.register(account::Account, (other_pk, Some(r.delegate.clone())));
    open_position(&w, &other);
    env.set_auths(&[]);

    w.set_xlm(CRASH);
    let a_auction = open_auction(&w, &r.account);
    open_auction(&w, &other);
    go_to_k(&w, &a_auction, 50);
    let armed = 300 * S7;
    arm_directly(&w, &r, armed, 0, &keeper);
    let acct = r.account.clone();

    // (a) The armed account's submit names the other user in request 9.
    let reqs = vec![
        env,
        pool::Request { request_type: REPAY, address: w.usdc.clone(), amount: armed },
        pool::Request { request_type: DELETE_LIQUIDATION_AUCTION, address: other.clone(), amount: 0 },
    ];
    delegated_submit_fails(&w, &r, "9 names another user", &reqs, armed, 220);

    // (b) from = the other user (whose auction request 9 would delete), paid
    // for by the armed account. Both parts go through the delegate.
    let reqs = auction_requests(&w, &other, armed);
    let with_pull = submit_invocation(&w, &other, &acct, &acct, &reqs, Some((&w.usdc, armed)));
    let no_pull = submit_invocation(&w, &other, &acct, &acct, &reqs, None);
    env.set_auths(&[
        delegated_entry(&w, &acct, &[&r.delegate], with_pull),
        delegated_entry(&w, &other, &[&r.delegate], no_pull),
    ]);
    let (res, ev) = expect_fail(env, "9 from another user", || w.pool().try_submit(&other, &acct, &acct, &reqs));
    assert!(res.is_err());
    assert_code(&ev, 206, "9 from another user");

    assert!(w.has_auction(&other), "the other user's auction is untouched");
    assert!(w.has_auction(&acct));
    let arm = RescueDelegateClient::new(env, &r.delegate).get_arm(&acct).unwrap();
    assert!(!arm.repay_used);
}

// ---------- partial rescues during an auction ----------

/// Spike position with `cap`, crashed to $0.225 with an auction at k=50.
/// HF is 0.9359567 and the target needs about 319 USDC: a 150 USDC cap
/// reaches about 1.026 (over Blend's 1.0000100, under the 1.05 trigger),
/// an 80 USDC cap only about 0.982.
fn auction_capped(cap: i128) -> (World, Rig) {
    let w = blend_world();
    let r = rig_with(&w, &PositionParams::default(), 30 * DAY, 0_3000000, cap);
    w.set_xlm(CRASH);
    let a = open_auction(&w, &r.account);
    go_to_k(&w, &a, 50);
    (w, r)
}

/// A capped rescue at the max still lands during an auction when it clears
/// Blend's own final check (submit.rs:186-195), and it cancels the auction.
/// The event says so.
#[test]
fn auction_partial_rescue_at_max_succeeds_and_emits_event() {
    let cap = 150 * S7;
    let (w, r) = auction_capped(cap);
    let env = &w.env;
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    let q = guard.quote(&r.account);
    print_quote("auction, cap 150", &q);
    assert!(q.amount == cap && q.hf_after < TRIGGER && q.hf_after >= fee::HF_FLOOR);
    let fee_amt = q.suggested_fee;

    env.set_auths(&rescue_entries_auction(&w, &r, &keeper, cap, fee_amt));
    lift_budget(env);
    let report = guard.rescue(&r.account, &keeper, &cap, &fee_amt);
    let events = env.events().all().filter_by_contract(&r.guard);
    assert_fits_mainnet(env, "auction partial rescue");
    let live = guard.health(&r.account);
    println!(
        "[auction partial] amount {} fee {}: HF {} -> {} (live {}), auction left: {}",
        fmt7(cap), fmt7(fee_amt), fmt7(report.hf_before), fmt7(report.hf_after), fmt7(live), w.has_auction(&r.account)
    );
    assert!(!w.has_auction(&r.account));
    assert!(report.hf_after > report.hf_before);
    assert!(report.hf_after >= fee::HF_FLOOR && report.hf_after < TRIGGER);
    assert_eq!(report.hf_after, live);
    assert_eq!(w.usdc_balance(&keeper), fee_amt);

    let want = guard::RescueEvent {
        account: r.account.clone(),
        keeper: keeper.clone(),
        amount: cap,
        fee: fee_amt,
        hf_before: report.hf_before,
        hf_after: report.hf_after,
        auction_cancelled: true,
    };
    println!("[auction partial] guard events: {}", events.events().len());
    assert_eq!(events.events(), &[soroban_sdk::Event::to_xdr(&want, env, &r.guard)]);
}

/// A capped rescue at the max that would leave HF under Blend's 1.0000100
/// cannot cancel the auction (InvalidHf, 1205); the guard refuses it first
/// with a typed error and nothing moves.
#[test]
fn auction_partial_rescue_below_blend_floor_is_typed() {
    let cap = 80 * S7;
    let (w, r) = auction_capped(cap);
    let env = &w.env;
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    let q = guard.quote(&r.account);
    print_quote("auction, cap 80", &q);
    assert!(q.amount == cap && q.hf_after > q.hf && q.hf_after < fee::HF_FLOOR);
    let before = (w.usdc_balance(&r.account), w.usdc_balance(&keeper));
    env.set_auths(&rescue_entries_auction(&w, &r, &keeper, cap, q.suggested_fee));
    let got = guard.try_rescue(&r.account, &keeper, &cap, &q.suggested_fee);
    println!("[auction, cap 80, at max] -> {:?}", got);
    assert_eq!(got.err(), Some(Ok(GuardError::BelowBlendHfFloor)));
    assert!(w.has_auction(&r.account));
    assert_eq!((w.usdc_balance(&r.account), w.usdc_balance(&keeper)), before);
}
