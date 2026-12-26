//! Security fixes from the independent review, against the vendored Blend
//! v2.0.0 pool (tests/common):
//! - TTL: after a rescue at ledger L, every entry it touched lives to at least
//!   L + TTL_EXTEND_TO (guard instance and code, registration, account
//!   instance and code, delegate instance and code).
//! - Donation grief: a rescue limited by the reserve tolerates a donation of
//!   up to max / 1000 (at least 1 stroop); a 1% donation forces a rebuild.
//! - register bounds: trigger in (1.0000100, 1.5], target in (trigger, 2.0], cap > 0.
//! - Oracle: the guard reads its oracle from the pool, whatever else exists.
//! - Fee base: amount = owed * 1.01 pays the fee on owed, and the report says
//!   what Blend actually repaid.

mod common;

use common::*;
use guard::{GuardClient, GuardError, TTL_EXTEND_TO, TTL_THRESHOLD};
use soroban_sdk::{
    contracttype,
    testutils::{Address as _, Deployer as _, Ledger, storage::Persistent as _},
    token::StellarAssetClient,
    Address,
};

/// Same encoding as the guard's private `Key` (contracttype encodes a variant
/// by name): the registration entry is `Account(address)`.
#[contracttype]
enum GuardKey {
    Config,
    Account(Address),
}

fn ttls(w: &World, r: &Rig) -> [(&'static str, u32); 7] {
    let env = &w.env;
    let d = env.deployer();
    let reg = env.as_contract(&r.guard, || env.storage().persistent().get_ttl(&GuardKey::Account(r.account.clone())));
    [
        ("guard instance", d.get_contract_instance_ttl(&r.guard)),
        ("guard code", d.get_contract_code_ttl(&r.guard)),
        ("registration", reg),
        ("account instance", d.get_contract_instance_ttl(&r.account)),
        ("account code", d.get_contract_code_ttl(&r.account)),
        ("delegate instance", d.get_contract_instance_ttl(&r.delegate)),
        ("delegate code", d.get_contract_code_ttl(&r.delegate)),
    ]
}

// ---------- TTL ----------

#[test]
fn rescue_extends_every_touched_entry_to_the_max() {
    let w = blend_world();
    let env = &w.env;
    let r = rig(&w);
    // Eight days later every entry has dropped below the threshold.
    let days = 8;
    env.ledger().with_mut(|l| {
        l.sequence_number += days * guard::LEDGERS_PER_DAY;
        l.timestamp += u64::from(days) * DAY;
    });
    w.restamp_prices(0_3000000);
    for (name, ttl) in ttls(&w, &r) {
        println!("[ttl] before: {name} {ttl}");
        assert!(ttl < TTL_THRESHOLD, "{name} should be below the threshold before the rescue");
    }

    w.set_xlm(0_2450000);
    let guard = GuardClient::new(env, &r.guard);
    let keeper = Address::generate(env);
    let q = guard.quote(&r.account);
    env.set_auths(&rescue_entries(&w, &r, &keeper, q.amount, q.suggested_fee));
    lift_budget(env);
    guard.rescue(&r.account, &keeper, &q.amount, &q.suggested_fee);
    let l = env.ledger().sequence();
    for (name, ttl) in ttls(&w, &r) {
        println!("[ttl] after the rescue at ledger {l}: {name} lives to {} (L + {ttl})", l + ttl);
        assert!(l + ttl >= l + TTL_EXTEND_TO, "{name} must live to at least L + TTL_EXTEND_TO");
    }
    assert_eq!(TTL_EXTEND_TO, rescue_delegate::TTL_EXTEND_TO);
    assert_eq!(TTL_EXTEND_TO, account::TTL_EXTEND_TO);
}

#[test]
fn register_extends_the_registration_and_guard() {
    let w = blend_world();
    let r = rig(&w);
    let [guard_i, guard_c, reg, _, acct_code, _, del_code] = ttls(&w, &r);
    for (name, ttl) in [guard_i, guard_c, reg, acct_code, del_code] {
        println!("[ttl] after register: {name} {ttl}");
        assert_eq!(ttl, TTL_EXTEND_TO, "{name}");
    }
}

// ---------- donation grief ----------

/// 25 USDC in the account, cap 500, XLM $0.245: the reserve binds and the
/// trigger is out of reach, so the keeper must use the max.
fn reserve_limited() -> (World, Rig, i128, i128) {
    let w = blend_world();
    let pp = PositionParams { keep_usdc: 25 * S7, ..PositionParams::default() };
    let r = rig_with(&w, &pp, 30 * DAY, 0_3000000, CAP);
    w.set_xlm(0_2450000);
    let q = GuardClient::new(&w.env, &r.guard).quote(&r.account);
    assert!(q.hf_after < TRIGGER, "the trigger is out of reach");
    let fee = guard::fee::fee_for(24 * S7, q.fee_bps).unwrap();
    let max = 25 * S7 - fee;
    (w, r, max, fee)
}

fn donate(w: &World, r: &Rig, amount: i128) {
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.usdc).mint(&r.account, &amount);
    w.env.set_auths(&[]);
}

fn rescue_after_donation(label: &str, donation: impl Fn(i128) -> i128) -> (Result<guard::RescueReport, GuardError>, World, Rig, i128, i128) {
    let (w, r, max, fee) = reserve_limited();
    let env = &w.env;
    let keeper = Address::generate(env);
    // The keeper pins amount = max in its auth entries, then the donation lands.
    let entries = rescue_entries(&w, &r, &keeper, max, fee);
    let d = donation(max);
    donate(&w, &r, d);
    env.set_auths(&entries);
    lift_budget(env);
    let got = GuardClient::new(env, &r.guard).try_rescue(&r.account, &keeper, &max, &fee);
    println!("[donation {label}] {} donated, keeper's amount {} (max now {}) -> {:?}", fmt7(d), fmt7(max), fmt7(max + d), got.as_ref().map(|r| r.as_ref().map(|x| x.hf_after)));
    let got = match got {
        Ok(Ok(rep)) => Ok(rep),
        Err(Ok(e)) => Err(e),
        other => panic!("[donation {label}] unexpected {other:?}"),
    };
    (got, w, r, max, d)
}

#[test]
fn one_stroop_donation_no_longer_blocks_the_rescue() {
    let (got, ..) = rescue_after_donation("1 stroop", |_| 1);
    let rep = got.expect("rescue lands");
    assert!(rep.hf_after > rep.hf_before);
}

#[test]
fn small_donation_no_longer_blocks_the_rescue() {
    // 0.05% of the max, under the 0.1% tolerance.
    let (got, ..) = rescue_after_donation("0.05%", |max| max * 5 / 10_000);
    let rep = got.expect("rescue lands");
    assert!(rep.hf_after > rep.hf_before);
}

#[test]
fn one_percent_donation_still_forces_a_rebuild() {
    let (got, w, r, max, d) = rescue_after_donation("1%", |max| max / 100);
    assert_eq!(got.err(), Some(GuardError::RescueTooSmall));
    // Nothing moved; the donation stays with the account, so with its owner.
    assert_eq!(w.usdc_balance(&r.account), 25 * S7 + d);
    // The keeper rebuilds at the new max and lands.
    let env = &w.env;
    let guard = GuardClient::new(env, &r.guard);
    let q = guard.quote(&r.account);
    let fee = guard::fee::fee_for(24 * S7, q.fee_bps).unwrap();
    let new_max = 25 * S7 + d - fee;
    let keeper = Address::generate(env);
    env.set_auths(&rescue_entries(&w, &r, &keeper, new_max, fee));
    lift_budget(env);
    let rep = guard.rescue(&r.account, &keeper, &new_max, &fee);
    println!("[donation 1%] rebuilt at {} (was {}): HF {} -> {}", fmt7(new_max), fmt7(max), fmt7(rep.hf_before), fmt7(rep.hf_after));
    assert!(rep.hf_after > rep.hf_before);
}

// ---------- register bounds ----------

#[test]
fn register_refuses_out_of_range_settings() {
    let w = blend_world();
    let r = rig(&w);
    let env = &w.env;
    env.mock_all_auths();
    let guard = GuardClient::new(env, &r.guard);
    let a = Address::generate(env);
    let cases: [(&str, i128, i128, i128, Option<GuardError>); 9] = [
        ("trigger at the Blend floor 1.0000100", 1_0000100, 1_1500000, CAP, Some(GuardError::TriggerOutOfRange)),
        ("trigger 1.5000001", 1_5000001, 1_6000000, CAP, Some(GuardError::TriggerOutOfRange)),
        ("trigger 1.5 is allowed", 1_5000000, 1_6000000, CAP, None),
        ("trigger just above the floor is allowed", 1_0000101, 1_1500000, CAP, None),
        ("target equal to trigger", 1_0500000, 1_0500000, CAP, Some(GuardError::TargetOutOfRange)),
        ("target 2.0000001", 1_0500000, 2_0000001, CAP, Some(GuardError::TargetOutOfRange)),
        ("target 2.0 is allowed", 1_0500000, 2_0000000, CAP, None),
        ("cap 0", 1_0500000, 1_1500000, 0, Some(GuardError::CapNotPositive)),
        ("cap -1", 1_0500000, 1_1500000, -1, Some(GuardError::CapNotPositive)),
    ];
    for (label, trigger, target, cap, want) in cases {
        let got = guard.try_register(&a, &trigger, &target, &cap);
        println!("[bounds] {label}: {got:?}");
        match want {
            Some(e) => assert_eq!(got.err(), Some(Ok(e)), "{label}"),
            None => assert!(matches!(got, Ok(Ok(()))), "{label}"),
        }
    }
}

// ---------- oracle ----------

#[test]
fn guard_takes_the_pools_oracle_not_another() {
    let w = blend_world();
    let env = &w.env;
    // A decoy oracle that says XLM crashed. A guard on this pool must ignore it.
    let decoy = env.register(DemoOracle, (Address::generate(env),));
    DemoOracleClient::new(env, &decoy).set_assets(&soroban_sdk::vec![env, w.xlm.clone(), w.usdc.clone()]);
    DemoOracleClient::new(env, &decoy).set_price(&decoy, &w.xlm, &0_1000000);
    DemoOracleClient::new(env, &decoy).set_price(&decoy, &w.usdc, &1_0000000);
    let r = rig(&w);
    let cfg = GuardClient::new(env, &r.guard).config();
    println!("[oracle] pool oracle {:?}, guard oracle {:?}, decoy {:?}", w.pool().get_config().oracle, cfg.oracle, decoy);
    assert_eq!(cfg.oracle, w.pool().get_config().oracle);
    assert_eq!(cfg.oracle, w.oracle);
    assert_ne!(cfg.oracle, decoy);
    // HF at the pool oracle's $0.30 (about 1.25), not the decoy's $0.10.
    let hf = GuardClient::new(env, &r.guard).health(&r.account);
    println!("[oracle] HF {}", fmt7(hf));
    assert!(hf > 1_2000000 && hf < 1_3000000);
}

// ---------- fee base ----------

#[test]
fn over_repay_pays_the_fee_on_owed_and_reports_what_blend_repaid() {
    let w = blend_world();
    let env = &w.env;
    let pp = PositionParams { keep_usdc: 2_000 * S7, ..PositionParams::default() };
    let r = rig_with(&w, &pp, 30 * DAY, 0_3000000, 2_000 * S7);
    // XLM stops counting as collateral (c_factor 0, through Blend's 7-day
    // reserve queue), so reaching any target needs the whole debt repaid:
    // needed = owed and the guard allows up to owed * 1.01.
    env.mock_all_auths();
    let xlm_cfg = pool::ReserveConfig {
        index: 0,
        decimals: 7,
        c_factor: 0,
        l_factor: 0,
        util: 0_5000000,
        max_util: 0_9500000,
        r_base: 0_0100000,
        r_one: 0_0500000,
        r_two: 0_5000000,
        r_three: 1_5000000,
        reactivity: 0_0000020,
        supply_cap: 1_000_000_000_000_000_000,
        enabled: true,
    };
    w.pool().queue_set_reserve(&w.xlm, &xlm_cfg);
    env.ledger().with_mut(|l| l.timestamp += 7 * DAY + 1);
    w.pool().set_reserve(&w.xlm);
    w.restamp_prices(0_3000000);
    env.set_auths(&[]);

    let guard = GuardClient::new(env, &r.guard);
    let q = guard.quote(&r.account);
    print_quote("c_factor 0", &q);
    let owed = q.needed_amount;
    let amount = owed * 101 / 100;
    let keeper = Address::generate(env);

    // A fee on the whole amount is above the bound: the base is owed.
    let fee_on_amount = guard::fee::fee_for(amount, q.fee_bps).unwrap();
    let fee = guard::fee::fee_for(owed, q.fee_bps).unwrap();
    assert!(fee_on_amount > fee);
    env.set_auths(&rescue_entries(&w, &r, &keeper, amount, fee_on_amount));
    lift_budget(env);
    let got = guard.try_rescue(&r.account, &keeper, &amount, &fee_on_amount);
    println!("[fee base] fee on amount {} -> {:?}", fmt7(fee_on_amount), got.as_ref().err());
    assert_eq!(got.err(), Some(Ok(GuardError::FeeAboveBound)));

    let before = w.usdc_balance(&r.account);
    env.set_auths(&rescue_entries(&w, &r, &keeper, amount, fee));
    lift_budget(env);
    let rep = guard.rescue(&r.account, &keeper, &amount, &fee);
    let spent = before - w.usdc_balance(&r.account);
    println!(
        "[fee base] owed {} amount {} (owed x 1.01): repaid {}, fee {}, account paid {}, HF after {}",
        fmt7(owed), fmt7(amount), fmt7(rep.repaid), fmt7(rep.fee), fmt7(spent), rep.hf_after
    );
    assert_eq!(rep.repaid, owed, "the report says what Blend repaid, not the amount sent");
    assert_eq!(rep.fee, fee);
    assert_eq!(spent, owed + fee, "Blend refunded the 1% over-repay");
    assert!(w.pool().get_positions(&r.account).liabilities.is_empty());
}
