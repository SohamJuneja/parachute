//! Item 1: the guard's HF post-condition.
//!
//! `guard.rescue` reverts with a typed error unless HF after the rescue is above
//! HF before and, unless the amount is the most the rescue may use (a capped or
//! reserve-limited partial rescue), at least the trigger. Two layers
//! (contracts/guard/src/lib.rs):
//! - pre-check: the mirror's prediction for the repay, before the pool is
//!   called (`RescueTooSmall`, 317);
//! - post-condition: positions and the oracle re-read after `pool.submit`
//!   (`PostHfNotImproved`, 318; `PostHfBelowTrigger`, 319).
//!
//! Against the real Blend v2.0.0 pool the mirror is exact, so an amount that
//! cannot lift HF to the trigger is stopped by the pre-check. The post-condition
//! is exercised with a pool that takes the repayment but does not reduce the
//! debt as Blend would (a stand-in for any mirror/pool divergence). Every path
//! under test uses real delegated auth, as in rescue_auth.rs.
//!
//! Partial rescues at the max, a keeper sending less than the max when the
//! trigger is out of reach (317), and the `rescue` event are tested at the end.

#![cfg(test)]

mod common;

use common::*;
use guard::{Guard, GuardClient, GuardError};
use rescue_delegate::{RescueDelegate, RescueDelegateClient};
use soroban_sdk::{
    testutils::{Address as _, Events as _},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env,
};
use std::cell::Cell;

/// Everything a reverted rescue must leave untouched.
#[derive(Debug, PartialEq, Eq)]
struct Observed {
    account_usdc: i128,
    keeper_usdc: i128,
    pool_usdc: i128,
    liabilities: i128,
    collateral: i128,
    arm_present: bool,
}

fn observe(w: &World, r: &Rig, keeper: &Address) -> Observed {
    let pos = w.pool().get_positions(&r.account);
    Observed {
        account_usdc: w.usdc_balance(&r.account),
        keeper_usdc: w.usdc_balance(keeper),
        pool_usdc: w.usdc_balance(&w.pool),
        liabilities: pos.liabilities.get(1).unwrap_or(0),
        collateral: pos.collateral.get(0).unwrap_or(0),
        arm_present: RescueDelegateClient::new(&w.env, &r.delegate).get_arm(&r.account).is_some(),
    }
}

#[test]
fn normal_rescue_passes_post_condition() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(0_2450000);
    let q = guard.quote(&r.account);
    print_quote("normal", &q);

    env.set_auths(&rescue_entries(&w, &r, &keeper, q.amount, q.suggested_fee));
    let report = guard.rescue(&r.account, &keeper, &q.amount, &q.suggested_fee);
    let live = guard.health(&r.account);
    println!(
        "[normal] HF {} -> {} (live re-read {}), trigger {}",
        fmt7(report.hf_before), fmt7(report.hf_after), fmt7(live), fmt7(TRIGGER)
    );
    assert!(report.hf_after > report.hf_before);
    assert!(report.hf_after >= TRIGGER);
    assert_eq!(report.hf_after, live);
    assert_eq!(report.hf_after, q.hf_after);
}

#[test]
fn rescue_too_small_reverts_and_nothing_moves() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(0_2450000);
    let q = guard.quote(&r.account);

    // 1 USDC lifts HF a little but not to the trigger; 1 stroop burns zero
    // dTokens after 30 days of interest (d_rate > 1e12), so HF does not move.
    for (label, amount) in [("1 USDC", S7), ("1 stroop", 1i128)] {
        let fee = amount * q.fee_bps / 10_000;
        let before = observe(&w, &r, &keeper);
        env.set_auths(&rescue_entries(&w, &r, &keeper, amount, fee));
        let got = guard.try_rescue(&r.account, &keeper, &amount, &fee);
        let after = observe(&w, &r, &keeper);
        println!("[too small, {label}] amount {} fee {} -> {:?}; state {:?}", fmt7(amount), fmt7(fee), got, after);
        assert_eq!(got.err(), Some(Ok(GuardError::RescueTooSmall)));
        assert_eq!(after, before, "a reverted rescue must leave every balance, position and the arm unchanged");
        assert!(!after.arm_present);
    }
}

// ---------- a pool that diverges from the mirror ----------

mod lying_pool {
    use super::common::pool::{AuctionData, PoolConfig, Positions, Request, Reserve};
    use soroban_sdk::{contract, contracterror, contractimpl, contracttype, token::TokenClient, Address, Env, Vec};

    #[contracttype]
    enum K {
        Pos,
        List,
        Res(Address),
        BurnPct,
        Oracle,
    }

    #[contracterror]
    #[derive(Copy, Clone, Debug, Eq, PartialEq)]
    #[repr(u32)]
    pub enum LieErr {
        NoAuction = 1,
    }

    /// Serves the four reads the guard makes like Blend does, and a `submit`
    /// that pulls the full repayment from `spender` (same auth shape as Blend,
    /// pool/src/contract.rs:459-462 and submit.rs:237-239) but burns only
    /// `burn_pct`% of the dTokens a real Repay would.
    #[contract]
    pub struct LyingPool;

    #[contractimpl]
    impl LyingPool {
        pub fn set(e: Env, positions: Positions, reserves: Vec<Reserve>, burn_pct: i128) {
            let mut list = Vec::new(&e);
            for r in reserves.iter() {
                list.push_back(r.asset.clone());
                e.storage().instance().set(&K::Res(r.asset.clone()), &r);
            }
            e.storage().instance().set(&K::List, &list);
            e.storage().instance().set(&K::Pos, &positions);
            e.storage().instance().set(&K::BurnPct, &burn_pct);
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
        pub fn get_auction(_e: Env, _auction_type: u32, _user: Address) -> Result<AuctionData, LieErr> {
            Err(LieErr::NoAuction)
        }
        pub fn submit(e: Env, from: Address, spender: Address, to: Address, requests: Vec<Request>) -> Positions {
            spender.require_auth();
            let _ = to;
            let burn_pct: i128 = e.storage().instance().get(&K::BurnPct).unwrap();
            let mut pos: Positions = e.storage().instance().get(&K::Pos).unwrap();
            for r in requests.iter() {
                TokenClient::new(&e, &r.address).transfer(&spender, e.current_contract_address(), &r.amount);
                let res: Reserve = e.storage().instance().get(&K::Res(r.address.clone())).unwrap();
                let i = res.config.index;
                let d = pos.liabilities.get(i).unwrap_or(0);
                // d_rate is 1e12 here, so a real Repay burns `amount` dTokens.
                let burnt = (r.amount * burn_pct / 100).min(d);
                pos.liabilities.set(i, d - burnt);
            }
            let _ = from;
            e.storage().instance().set(&K::Pos, &pos);
            pos
        }
    }
}

fn reserve(asset: &Address, index: u32, c_factor: u32, l_factor: u32) -> pool::Reserve {
    pool::Reserve {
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
            b_supply: 100_000 * S7,
            backstop_credit: 0,
            d_rate: 1_000_000_000_000,
            d_supply: 100_000 * S7,
            ir_mod: 1_0000000,
            last_time: 0,
        },
        scalar: 1_0000000,
    }
}

/// Lying pool with the spike position (10,000 XLM, 1,800 USDC dTokens), a real
/// account, rescue delegate and guard wired to it, XLM at $0.245.
fn lying_world(burn_pct: i128) -> (World, Rig) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let oracle = env.register(DemoOracle, (Address::generate(&env),));
    let oc = DemoOracleClient::new(&env, &oracle);
    oc.set_assets(&soroban_sdk::vec![&env, xlm.clone(), usdc.clone()]);
    oc.set_price(&oc.address, &xlm, &0_2450000);
    oc.set_price(&oc.address, &usdc, &1_0000000);

    let pool_id = env.register(lying_pool::LyingPool, ());
    lying_pool::LyingPoolClient::new(&env, &pool_id).set(
        &pool::Positions {
            collateral: soroban_sdk::map![&env, (0u32, 10_000 * S7)],
            liabilities: soroban_sdk::map![&env, (1u32, 1_800 * S7)],
            supply: soroban_sdk::map![&env],
        },
        &vec![&env, reserve(&xlm, 0, 0_7500000, 0), reserve(&usdc, 1, 0_9000000, 0_9500000)],
        &burn_pct,
    );

    let owner_key = ed25519_dalek::SigningKey::from_bytes(&[42u8; 32]);
    let owner = key_owner(&env, &owner_key);
    let guard = Address::generate(&env);
    let delegate = env.register(RescueDelegate, (guard.clone(), pool_id.clone(), usdc.clone()));
    lying_pool::LyingPoolClient::new(&env, &pool_id).set_oracle(&oracle);
    env.register_at(&guard, Guard, (pool_id.clone(), usdc.clone(), delegate.clone()));
    let account = env.register(account::Account, (owner, Some(delegate.clone())));
    StellarAssetClient::new(&env, &usdc).mint(&account, &(500 * S7));
    GuardClient::new(&env, &guard).register(&account, &TRIGGER, &TARGET, &CAP);
    env.set_auths(&[]);
    let w = World { env, pool: pool_id, oracle, xlm, usdc, nonce: Cell::new(0) };
    (w, Rig { guard, delegate, account, owner_key })
}

fn lying_observe(w: &World, r: &Rig, keeper: &Address) -> Observed {
    let pos = lying_pool::LyingPoolClient::new(&w.env, &w.pool).get_positions(&r.account);
    Observed {
        account_usdc: w.usdc_balance(&r.account),
        keeper_usdc: TokenClient::new(&w.env, &w.usdc).balance(keeper),
        pool_usdc: w.usdc_balance(&w.pool),
        liabilities: pos.liabilities.get(1).unwrap_or(0),
        collateral: pos.collateral.get(0).unwrap_or(0),
        arm_present: RescueDelegateClient::new(&w.env, &r.delegate).get_arm(&r.account).is_some(),
    }
}

/// The pool takes the money and burns nothing: the pre-check passes (the
/// mirror predicts the target), the post-condition sees HF unchanged.
#[test]
fn post_condition_catches_pool_that_does_not_repay() {
    post_condition_case(0, GuardError::PostHfNotImproved);
}

/// The pool burns a tenth of what it should: HF rises but stays under the trigger.
#[test]
fn post_condition_catches_pool_that_repays_too_little() {
    post_condition_case(10, GuardError::PostHfBelowTrigger);
}

fn post_condition_case(burn_pct: i128, want: GuardError) {
    let (w, r) = lying_world(burn_pct);
    let env = &w.env;
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    let q = guard.quote(&r.account);
    print_quote(&std::format!("lying pool burn {burn_pct}%"), &q);
    assert!(q.hf_after >= TRIGGER, "the mirror predicts a full rescue");

    let before = lying_observe(&w, &r, &keeper);
    env.set_auths(&rescue_entries(&w, &r, &keeper, q.amount, q.suggested_fee));
    let got = guard.try_rescue(&r.account, &keeper, &q.amount, &q.suggested_fee);
    let after = lying_observe(&w, &r, &keeper);
    println!("[lying pool burn {burn_pct}%] -> {:?}; before {:?}; after {:?}", got, before, after);
    assert_eq!(got.err(), Some(Ok(want)));
    assert_eq!(after, before, "the pulled repayment, the arm and the positions all roll back");
}

// ---------- partial rescues at the max ----------

/// The most `guard.rescue` lets this rescue use: min(cap, balance - fee,
/// needed * (1 + NEEDED_SLACK_BPS / 10000)), as in contracts/guard/src/lib.rs.
fn max_amount(cap: i128, balance: i128, fee_amt: i128, needed: i128) -> i128 {
    let bound = needed * (10_000 + guard::NEEDED_SLACK_BPS) / 10_000;
    cap.min(balance - fee_amt).min(bound)
}

/// Spike position at $0.245: HF 1.019, the target needs about 195 USDC and the
/// trigger (1.05) about 50. A 30 USDC cap, or a 25 USDC balance, leaves the
/// trigger out of reach.
fn capped(cap: i128, keep: i128) -> (World, Rig) {
    let w = blend_world();
    let pp = PositionParams { keep_usdc: keep, ..PositionParams::default() };
    let r = rig_with(&w, &pp, 30 * DAY, 0_3000000, cap);
    w.set_xlm(0_2450000);
    (w, r)
}

#[test]
fn capped_partial_rescue_succeeds_and_improves_hf() {
    let (w, r) = capped(30 * S7, 400 * S7);
    let env = &w.env;
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    let q = guard.quote(&r.account);
    print_quote("capped at 30", &q);
    assert!(q.needed_amount > 30 * S7 && q.amount == 30 * S7 && q.hf_after < TRIGGER);
    let fee_amt = q.suggested_fee;
    let max = max_amount(30 * S7, w.usdc_balance(&r.account), fee_amt, q.needed_amount);
    assert_eq!(max, 30 * S7, "the cap binds");

    env.set_auths(&rescue_entries(&w, &r, &keeper, max, fee_amt));
    let report = guard.rescue(&r.account, &keeper, &max, &fee_amt);
    let live = guard.health(&r.account);
    println!("[capped partial] amount {} (max) fee {}: HF {} -> {} (live {}), trigger {}",
        fmt7(max), fmt7(fee_amt), fmt7(report.hf_before), fmt7(report.hf_after), fmt7(live), fmt7(TRIGGER));
    assert!(report.hf_after > report.hf_before);
    assert!(report.hf_after < TRIGGER, "a partial rescue: the trigger was out of reach");
    assert_eq!(report.hf_after, live);
    assert_eq!(w.usdc_balance(&keeper), fee_amt);
}

#[test]
fn reserve_limited_partial_rescue_succeeds() {
    // 25 USDC in the account, cap 500: the balance after the fee binds.
    let (w, r) = capped(CAP, 25 * S7);
    let env = &w.env;
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    let q = guard.quote(&r.account);
    print_quote("reserve 25", &q);
    let fee_amt = guard::fee::fee_for(24 * S7, q.fee_bps).unwrap();
    let max = max_amount(CAP, 25 * S7, fee_amt, q.needed_amount);
    assert_eq!(max, 25 * S7 - fee_amt, "the balance binds");

    env.set_auths(&rescue_entries(&w, &r, &keeper, max, fee_amt));
    let report = guard.rescue(&r.account, &keeper, &max, &fee_amt);
    println!("[reserve partial] amount {} fee {}: HF {} -> {}, account left {}",
        fmt7(max), fmt7(fee_amt), fmt7(report.hf_before), fmt7(report.hf_after), fmt7(w.usdc_balance(&r.account)));
    assert!(report.hf_after > report.hf_before && report.hf_after < TRIGGER);
    assert_eq!(w.usdc_balance(&r.account), 0);
}

#[test]
fn below_max_when_trigger_unreachable_is_refused() {
    let (w, r) = capped(30 * S7, 400 * S7);
    let env = &w.env;
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    let q = guard.quote(&r.account);
    assert!(q.hf_after < TRIGGER, "the trigger is out of reach");
    let fee_amt = q.suggested_fee;
    let max = max_amount(30 * S7, w.usdc_balance(&r.account), fee_amt, q.needed_amount);
    // Inside the donation tolerance (max / 1000) counts as the max; one stroop
    // below it does not.
    let tol = (max / guard::DONATION_TOLERANCE_DIV).max(1);
    for (label, amount) in [("max - tolerance - 1 stroop", max - tol - 1), ("20 USDC", 20 * S7)] {
        // A fee inside the bound for this amount, so only the amount is at fault.
        let fee_amt = fee_amt.min(guard::fee::fee_for(amount, q.fee_bps).unwrap());
        let before = observe(&w, &r, &keeper);
        env.set_auths(&rescue_entries(&w, &r, &keeper, amount, fee_amt));
        let got = guard.try_rescue(&r.account, &keeper, &amount, &fee_amt);
        println!("[below max, {label}] amount {} (max {}) -> {:?}", fmt7(amount), fmt7(max), got);
        assert_eq!(got.err(), Some(Ok(GuardError::RescueTooSmall)));
        assert_eq!(observe(&w, &r, &keeper), before);
    }
}

// ---------- the rescue event ----------

#[test]
fn rescue_event_is_published() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    w.set_xlm(0_2450000);
    let q = guard.quote(&r.account);
    env.set_auths(&rescue_entries(&w, &r, &keeper, q.amount, q.suggested_fee));
    let report = guard.rescue(&r.account, &keeper, &q.amount, &q.suggested_fee);
    let events = env.events().all().filter_by_contract(&r.guard);
    let want = guard::RescueEvent {
        account: r.account.clone(),
        keeper: keeper.clone(),
        amount: q.amount,
        fee: q.suggested_fee,
        hf_before: report.hf_before,
        hf_after: report.hf_after,
        auction_cancelled: false,
    };
    println!("[event] guard events: {}; {:?}", events.events().len(), events.events().first().map(|e| std::format!("{:?}", e.body)));
    assert_eq!(events.events(), &[soroban_sdk::Event::to_xdr(&want, env, &r.guard)]);
    let topics = read_topics(env, &events.events()[0]);
    assert_eq!(topics, std::vec!["rescue".to_string(), std::format!("{:?}", r.account), std::format!("{:?}", keeper)]);
}

/// Topic 0 as a symbol string, then the two addresses, decoded from the raw XDR.
pub fn read_topics(env: &Env, e: &soroban_sdk::xdr::ContractEvent) -> std::vec::Vec<std::string::String> {
    use soroban_sdk::{xdr::ContractEventBody, TryFromVal, Val};
    let ContractEventBody::V0(b) = &e.body;
    b.topics
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let v = Val::try_from_val(env, t).unwrap();
            if i == 0 {
                soroban_sdk::Symbol::try_from_val(env, &v).unwrap().to_string()
            } else {
                std::format!("{:?}", Address::try_from_val(env, &v).unwrap())
            }
        })
        .collect()
}
