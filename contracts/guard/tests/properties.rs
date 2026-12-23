//! Item 3: property tests, 256 cases each, against the vendored Blend v2.0.0
//! pool wasm with real delegated auth.
//!
//! Every case builds a fresh world with random reserve factors, lender
//! liquidity, opening XLM price, position size, borrow size, interest period,
//! price crash, an optional live liquidation auction at a random offset, and
//! random rescue inputs. Properties:
//!
//! - P1 `successful_rescue_never_lowers_hf`: HF rises, and reaches the
//!   trigger unless the amount was the most the rescue may use (a partial
//!   rescue); during an auction HF also clears Blend's 1.0000100.
//! - P2 `fee_never_exceeds_curve_bound`
//! - P3 `arm_never_usable_twice`
//! - P4 `guard_never_panics`: any input gives `Ok` or a typed `GuardError`.
//!
//! The RNG is proptest's deterministic ChaCha stream, so a run is reproducible;
//! set `PARACHUTE_PROPTEST_RANDOM=1` for a fresh seed. A failing case prints
//! its shrunk inputs.

#![cfg(test)]

mod common;

use common::*;
use guard::{fee, GuardClient, GuardError};
use proptest::prelude::*;
use proptest::test_runner::{Config, RngAlgorithm, TestCaseError, TestRng, TestRunner};
use rescue_delegate::RescueDelegateClient;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::TokenClient,
    vec, Address,
};
use std::cell::Cell;

const CASES: u32 = 256;

/// Random world and position.
#[derive(Clone, Debug)]
struct Scenario {
    xlm_c_factor: u32,
    usdc_l_factor: u32,
    p0: i128,
    collateral_xlm: i128,
    /// Borrow as a share (bps) of the largest borrow Blend allows at p0.
    borrow_bps: i128,
    /// USDC the account keeps, as a share (bps) of the borrow.
    keep_bps: i128,
    /// Lender liquidity on top of what the borrow needs.
    extra_liquidity: i128,
    interest_days: u64,
    /// HF the crash aims for, bps of 1.0 (the crash price is p0 scaled by
    /// this over the HF measured at p0; HF is linear in the XLM price).
    hf_target_bps: i128,
    open_auction: bool,
    k: u32,
    cap_usdc: i128,
}

fn scenario() -> impl Strategy<Value = Scenario> {
    (
        (0_5000000u32..=0_9000000, 0_7000000u32..=1_0000000, 0_1000000i128..=1_0000000),
        (1_000i128..=200_000, 5_000i128..=9_800, 300i128..=6_000, 0i128..=1_000_000),
        (0u64..=90, prop_oneof![4 => 7_000i128..=10_490, 1 => 10_500i128..=12_000], any::<bool>(), 0u32..=300, prop_oneof![Just(500i128), 50i128..=1_000_000]),
    )
        .prop_map(|((xc, ul, p0), (coll, bb, kb, extra), (days, crash, auction, k, cap))| Scenario {
            xlm_c_factor: xc,
            usdc_l_factor: ul,
            p0,
            collateral_xlm: coll * S7,
            borrow_bps: bb,
            keep_bps: kb,
            extra_liquidity: extra * S7,
            interest_days: days,
            hf_target_bps: crash,
            open_auction: auction,
            k,
            cap_usdc: cap * S7,
        })
}

struct Built {
    w: World,
    r: Rig,
    keeper: Address,
    auction: bool,
    cap: i128,
}

fn build(s: &Scenario) -> Built {
    // Largest borrow with HF >= 1.0000100 at p0 (submit.rs:186-191), times borrow_bps.
    let max_borrow = s.collateral_xlm * s.p0 / S7 * i128::from(s.xlm_c_factor) / S7 * i128::from(s.usdc_l_factor) / 1_0000100;
    let borrow = (max_borrow * s.borrow_bps / 10_000).max(S7);
    let keep = borrow * s.keep_bps / 10_000;
    // Utilization must stay under max_util 0.95 (reserve config in common).
    let lender = borrow * 100 / 90 + s.extra_liquidity + 100 * S7;
    let wp = WorldParams {
        xlm_c_factor: s.xlm_c_factor,
        usdc_l_factor: s.usdc_l_factor,
        lender_usdc: lender,
        xlm_price: s.p0,
        ..WorldParams::default()
    };
    let w = blend_world_with(&wp);
    let pp = PositionParams { collateral_xlm: s.collateral_xlm, borrow_usdc: borrow, keep_usdc: keep };
    let r = rig_with(&w, &pp, s.interest_days * DAY, s.p0, s.cap_usdc);
    let hf0 = GuardClient::new(&w.env, &r.guard).health(&r.account);
    w.set_xlm((s.p0 * s.hf_target_bps / 10_000 * S7 / hf0).max(1));
    let mut auction = false;
    if s.open_auction {
        let env = &w.env;
        let bid = vec![env, w.usdc.clone()];
        let lot = vec![env, w.xlm.clone()];
        for pct in 1..=100u32 {
            if let Ok(Ok(a)) = w.pool().try_new_auction(&0, &r.account, &bid, &lot, &pct) {
                env.ledger().with_mut(|l| {
                    let target = a.block + s.k;
                    l.timestamp += 5 * u64::from(target - l.sequence_number);
                    l.sequence_number = target;
                });
                auction = true;
                break;
            }
        }
    }
    let keeper = Address::generate(&w.env);
    Built { w, r, keeper, auction, cap: s.cap_usdc }
}

fn runner() -> TestRunner {
    let config = Config { cases: CASES, failure_persistence: None, ..Config::default() };
    if std::env::var("PARACHUTE_PROPTEST_RANDOM").is_ok() {
        TestRunner::new(config)
    } else {
        TestRunner::new_with_rng(config, TestRng::deterministic_rng(RngAlgorithm::ChaCha))
    }
}

/// Amount as a share of the quoted amount, fee as a share of the curve's max
/// fee for that amount, so that most cases sit near the boundaries.
#[derive(Clone, Debug)]
struct Pick {
    amount_permille: i128,
    fee_permille: i128,
}

/// amount_permille sentinel: send exactly the max this rescue may use.
const MAX_PERMILLE: i128 = 0;

fn pick() -> impl Strategy<Value = Pick> {
    (
        prop_oneof![2 => Just(1_000i128), 1 => Just(MAX_PERMILLE), 2 => 900i128..=1_010, 1 => 1i128..=1_010],
        prop_oneof![2 => Just(900i128), 3 => 0i128..=1_000, 1 => 1_000i128..=1_100],
    )
        .prop_map(|(a, f)| Pick { amount_permille: a, fee_permille: f })
}

/// Outcome tally, printed at the end of each property.
#[derive(Default)]
struct Tally {
    ok: Cell<u32>,
    ok_auction: Cell<u32>,
    ok_partial: Cell<u32>,
    typed: std::cell::RefCell<std::collections::BTreeMap<u32, u32>>,
    not_rescuable: Cell<u32>,
}

impl Tally {
    fn typed(&self, e: GuardError) {
        *self.typed.borrow_mut().entry(e as u32).or_default() += 1;
    }
    fn print(&self, label: &str) {
        println!(
            "[{label}] {CASES} cases: {} rescued ({} during an auction{}), {} not rescuable at quote time, typed errors by code {:?}",
            self.ok.get(),
            self.ok_auction.get(),
            // only P1 counts partial rescues
            if self.ok_partial.get() > 0 { std::format!(", {} partial at the max", self.ok_partial.get()) } else { std::string::String::new() },
            self.not_rescuable.get(),
            self.typed.borrow()
        );
    }
}

/// Runs one quoted rescue. Returns None when the account cannot be rescued
/// (quote refuses), else the result plus HF and balances before.
struct Attempt {
    amount: i128,
    fee: i128,
    hf_before: i128,
    acct_before: i128,
    /// min(cap, balance - fee, needed * slack), as in guard.rescue.
    max: i128,
    res: Result<guard::RescueReport, GuardError>,
}

fn attempt(b: &Built, p: &Pick) -> Result<Option<Attempt>, TestCaseError> {
    let env = &b.w.env;
    let g = GuardClient::new(env, &b.r.guard);
    let q = match g.try_quote(&b.r.account) {
        Ok(Ok(q)) => q,
        Err(Ok(_)) => return Ok(None),
        other => return Err(TestCaseError::fail(std::format!("quote not typed: {other:?}"))),
    };
    let hf_before = g.health(&b.r.account);
    let acct_before = b.w.usdc_balance(&b.r.account);
    let bound = q.needed_amount * (10_000 + guard::NEEDED_SLACK_BPS) / 10_000;
    let max_for = |fee_amt: i128| b.cap.min(acct_before - fee_amt).min(bound);
    let fee_of = |amount: i128| fee::fee_for(amount, q.fee_bps).unwrap() * p.fee_permille / 1_000;
    let (amount, fee_amt) = if p.amount_permille == MAX_PERMILLE {
        // fee from the quoted amount, then the max for that fee, then the fee
        // for the max (smaller or equal), whose max is then at least as large,
        // so the fee stays within the bound for the amount sent.
        let fee1 = fee_of(max_for(fee_of(q.amount)).max(0));
        (max_for(fee1).max(1), fee1)
    } else {
        let amount = (q.amount * p.amount_permille / 1_000).max(1);
        (amount, fee_of(amount))
    };
    let max = max_for(fee_amt);
    env.set_auths(&rescue_entries_auto(&b.w, &b.r, &b.keeper, amount, fee_amt));
    lift_budget(env);
    let res = match g.try_rescue(&b.r.account, &b.keeper, &amount, &fee_amt) {
        Ok(Ok(rep)) => {
            assert_fits_mainnet(env, "");
            Ok(rep)
        }
        Err(Ok(e)) => Err(e),
        other => return Err(TestCaseError::fail(std::format!("rescue not typed: {other:?}; diag tail {:?}", tail(env)))),
    };
    Ok(Some(Attempt { amount, fee: fee_amt, hf_before, acct_before, max, res }))
}

fn tail(env: &soroban_sdk::Env) -> std::vec::Vec<std::string::String> {
    let ev = diag_lines(env);
    ev.iter().rev().take(4).map(|e| first_line(e).chars().take(240).collect()).collect()
}

fn has_code(ev: &[std::string::String], code: u32) -> bool {
    let needle = std::format!("Error(Contract, #{code})");
    ev.iter().any(|e| e.contains(&needle))
}

#[test]
fn successful_rescue_never_lowers_hf() {
    let t = Tally::default();
    runner()
        .run(&(scenario(), pick()), |(s, p)| {
            let b = build(&s);
            let Some(a) = attempt(&b, &p)? else {
                t.not_rescuable.set(t.not_rescuable.get() + 1);
                return Ok(());
            };
            match a.res {
                Ok(rep) => {
                    t.ok.set(t.ok.get() + 1);
                    if b.auction {
                        t.ok_auction.set(t.ok_auction.get() + 1);
                    }
                    let live = GuardClient::new(&b.w.env, &b.r.guard).health(&b.r.account);
                    prop_assert!(live > a.hf_before, "HF {} -> {} for {s:?} {p:?}", a.hf_before, live);
                    if live < TRIGGER {
                        t.ok_partial.set(t.ok_partial.get() + 1);
                        prop_assert_eq!(a.amount, a.max, "partial rescue below the max for {:?} {:?}", s, p);
                    }
                    if b.auction {
                        prop_assert!(live >= fee::HF_FLOOR, "auction rescue left HF {} for {s:?} {p:?}", live);
                    }
                    prop_assert_eq!(rep.hf_before, a.hf_before);
                    prop_assert_eq!(rep.hf_after, live);
                }
                Err(e) => t.typed(e),
            }
            Ok(())
        })
        .unwrap();
    t.print("P1 HF never lowered");
    assert!(t.ok.get() > 0 && t.ok_auction.get() > 0, "P1 must see successful rescues, with and without an auction");
    assert!(t.ok_partial.get() > 0, "P1 must see partial rescues at the max");
}

#[test]
fn fee_never_exceeds_curve_bound() {
    let t = Tally::default();
    runner()
        .run(&(scenario(), pick()), |(s, p)| {
            let b = build(&s);
            let Some(a) = attempt(&b, &p)? else {
                t.not_rescuable.set(t.not_rescuable.get() + 1);
                return Ok(());
            };
            match a.res {
                Ok(rep) => {
                    t.ok.set(t.ok.get() + 1);
                    if b.auction {
                        t.ok_auction.set(t.ok_auction.get() + 1);
                    }
                    // hf_before measured independently with guard.health before the call.
                    let bound = a.amount * fee::fee_bps(a.hf_before, TRIGGER) / 10_000;
                    let keeper_got = TokenClient::new(&b.w.env, &b.w.usdc).balance(&b.keeper);
                    prop_assert!(rep.fee <= bound, "fee {} over bound {} for {s:?} {p:?}", rep.fee, bound);
                    prop_assert_eq!(keeper_got, a.fee);
                    prop_assert_eq!(rep.fee, a.fee);
                    prop_assert_eq!(a.acct_before - b.w.usdc_balance(&b.r.account), a.amount + a.fee);
                    if a.hf_before < S7 {
                        prop_assert_eq!(rep.fee_bps, fee::MAX_FEE_BPS);
                    }
                }
                Err(e) => {
                    if e == GuardError::FeeAboveBound {
                        let bound = a.amount * fee::fee_bps(a.hf_before, TRIGGER) / 10_000;
                        prop_assert!(a.fee > bound, "refused a fee {} within the bound {}", a.fee, bound);
                    }
                    t.typed(e)
                }
            }
            Ok(())
        })
        .unwrap();
    t.print("P2 fee bound");
    assert!(t.ok.get() > 0);
}

#[test]
fn arm_never_usable_twice() {
    let t = Tally::default();
    let reuse_checks = Cell::new(0u32);
    runner()
        .run(&(scenario(), pick(), 1i128..=1_000), |(s, p, again_permille)| {
            let b = build(&s);
            let Some(a) = attempt(&b, &p)? else {
                t.not_rescuable.set(t.not_rescuable.get() + 1);
                return Ok(());
            };
            let Ok(_) = a.res else {
                t.typed(a.res.unwrap_err());
                return Ok(());
            };
            t.ok.set(t.ok.get() + 1);
            if b.auction {
                t.ok_auction.set(t.ok_auction.get() + 1);
            }
            let (w, r) = (&b.w, &b.r);
            let env = &w.env;
            let acct = &r.account;
            let arm = RescueDelegateClient::new(env, &r.delegate).get_arm(acct).unwrap();
            prop_assert!(arm.repay_used);
            prop_assert_eq!(arm.fee_used, a.fee > 0);

            // Same ledger: a second Repay of any size up to the armed amount.
            let again = (a.amount * again_permille / 1_000).max(1);
            let reqs = req(env, REPAY, &w.usdc, again);
            let root = submit_invocation(w, acct, acct, acct, &reqs, Some((&w.usdc, again)));
            env.set_auths(&[delegated_entry(w, acct, &[&r.delegate], root)]);
            let res = w.pool().try_submit(acct, acct, acct, &reqs);
            prop_assert!(res.is_err() && has_code(&diag_lines(env), 203), "second repay not refused with 203: {res:?}");

            // Same ledger: the fee again.
            if a.fee > 0 {
                env.set_auths(&[delegated_entry(w, acct, &[&r.delegate], fee_invocation(w, acct, &b.keeper, a.fee))]);
                let res = TokenClient::new(env, &w.usdc).try_transfer(acct, &b.keeper, &a.fee);
                prop_assert!(res.is_err() && has_code(&diag_lines(env), 218), "second fee not refused with 218: {res:?}");
            }

            // Next ledger: the arm is stale.
            env.ledger().with_mut(|l| {
                l.sequence_number += 1;
                l.timestamp += 5;
            });
            let root = submit_invocation(w, acct, acct, acct, &reqs, Some((&w.usdc, again)));
            env.set_auths(&[delegated_entry(w, acct, &[&r.delegate], root)]);
            let res = w.pool().try_submit(acct, acct, acct, &reqs);
            prop_assert!(res.is_err() && has_code(&diag_lines(env), 202), "stale arm not refused with 202: {res:?}");
            reuse_checks.set(reuse_checks.get() + 1);
            Ok(())
        })
        .unwrap();
    t.print("P3 arm single use");
    println!("[P3 arm single use] reuse attempts refused in {} rescued cases", reuse_checks.get());
    assert!(reuse_checks.get() > 0);
}

/// Inputs a hostile or buggy keeper could send.
#[derive(Clone, Debug)]
enum Raw {
    /// Share of the quoted amount, permille.
    Quoted(i128),
    Exact(i128),
}

fn raw_amount() -> impl Strategy<Value = Raw> {
    prop_oneof![
        2 => (900i128..=1_010).prop_map(Raw::Quoted),
        2 => (0i128..=2_000).prop_map(Raw::Quoted),
        1 => prop_oneof![
            Just(0i128), Just(-1), Just(1), Just(i128::MAX), Just(i128::MIN), Just(i128::MAX / 2),
            any::<i128>(), (-(1i128 << 80))..(1i128 << 80)
        ].prop_map(Raw::Exact),
    ]
}

#[derive(Clone, Debug)]
struct Chaos {
    amount: Raw,
    fee: Raw,
    registered: bool,
    /// Seconds past the last price stamp; above 24h the oracle price is stale.
    /// (demo_oracle refuses a price <= 0 itself, NonPositivePrice 401, so a
    /// zero price cannot reach the guard through it.)
    age_secs: u64,
}

fn chaos() -> impl Strategy<Value = Chaos> {
    (raw_amount(), raw_amount(), prop::bool::weighted(0.9), prop_oneof![4 => Just(0u64), 1 => 0u64..=200_000])
        .prop_map(|(amount, fee, registered, age_secs)| Chaos { amount, fee, registered, age_secs })
}

#[test]
fn guard_never_panics() {
    let t = Tally::default();
    runner()
        .run(&(scenario(), chaos()), |(s, c)| {
            let b = build(&s);
            let env = &b.w.env;
            let g = GuardClient::new(env, &b.r.guard);
            if c.age_secs > 0 {
                env.ledger().with_mut(|l| l.timestamp += c.age_secs);
            }
            let target = if c.registered { b.r.account.clone() } else { Address::generate(env) };
            let q = g.try_quote(&b.r.account);
            let (qa, qbps) = match &q {
                Ok(Ok(q)) => (q.amount, q.fee_bps),
                _ => (100 * S7, fee::MAX_FEE_BPS),
            };
            let amount = match c.amount {
                Raw::Quoted(pm) => qa * pm / 1_000,
                Raw::Exact(v) => v,
            };
            let fee_amt = match c.fee {
                // Share of the curve's max fee for this amount (0 if it overflows).
                Raw::Quoted(pm) => fee::fee_for(amount, qbps).unwrap_or(0) / 1_000 * pm,
                Raw::Exact(v) => v,
            };
            if c.registered && amount > 0 && fee_amt >= 0 {
                env.set_auths(&rescue_entries_auto(&b.w, &b.r, &b.keeper, amount, fee_amt));
            } else {
                env.set_auths(&[]);
            }
            lift_budget(env);
            match g.try_rescue(&target, &b.keeper, &amount, &fee_amt) {
                Ok(Ok(_)) => {
                    t.ok.set(t.ok.get() + 1);
                    if b.auction {
                        t.ok_auction.set(t.ok_auction.get() + 1);
                    }
                }
                Err(Ok(e)) => t.typed(e),
                other => {
                    return Err(TestCaseError::fail(std::format!(
                        "untyped result {other:?} for {s:?} {c:?} amount {amount} fee {fee_amt}; diag tail {:?}",
                        tail(env)
                    )))
                }
            }
            // The read-only entry points are typed too.
            for (name, r) in [
                ("quote", g.try_quote(&target).map(|_| ()).map_err(|e| e.map(|_| ()))),
                ("health", g.try_health(&target).map(|_| ()).map_err(|e| e.map(|_| ()))),
            ] {
                if let Err(Err(e)) = r {
                    return Err(TestCaseError::fail(std::format!("{name} not typed: {e:?} for {s:?} {c:?}")));
                }
            }
            Ok(())
        })
        .unwrap();
    t.print("P4 typed errors only");
}
