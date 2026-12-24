#![no_std]
//! Guard (spike): conditional rescue of a Parachute account's Blend debt.
//!
//! `rescue(account, keeper, amount)` is permissionless. The keeper chooses the
//! repay amount (so its pinned auth entry survives interest accrual between
//! simulation and inclusion); the guard bounds it. Before the pool is on the
//! call stack the guard reads Blend positions and reserves plus the SEP-40
//! oracle and computes HF with `health` (a pure mirror of Blend's math). It
//! refuses with a typed error unless every bound holds, then arms the rescue
//! delegate for exactly (amount, fee, keeper), calls
//! `pool.submit(account, account, account, requests)`, and pays the keeper
//! `usdc.transfer(account, keeper, fee)`.
//!
//! `requests` is `[Repay amount]`, or `[Repay amount, DeleteLiquidationAuction]`
//! when a user-liquidation auction is live for the account. Blend v2.0.0
//! refuses any submit that leaves `from` with a live liquidation auction
//! (pool/src/pool/submit.rs:170-177, `AuctionInProgress`), so a lone Repay
//! cannot land during an auction. Request 9 deletes it in the same submit
//! (pool/src/pool/actions.rs:267-276 calling pool/src/auctions/auction.rs:121-126)
//! and turns on the final health check (submit.rs:186-195), which requires
//! HF >= 1.0000100 and collateral >= the pool's `min_collateral`.
//!
//! Rescue outcome rule: HF after must be above HF before, always. It must
//! also reach the trigger, unless `amount` is the most this rescue may use,
//! `min(cap, balance - fee, needed * (1 + NEEDED_SLACK_BPS / 10000))`: a
//! rescue limited by the cap or the account's reserve still lowers the
//! liquidation risk, so it is allowed to land short of the trigger. During an
//! auction Blend's own final check still applies (HF >= 1.0000100,
//! submit.rs:186-195); the guard refuses a rescue that would miss it first
//! (`BelowBlendHfFloor`). The rule is checked twice, each time with typed
//! errors that revert everything:
//! - before the pool is called, on the mirror's predicted HF (`RescueTooSmall`,
//!   `BelowBlendHfFloor`);
//! - after the submit, on positions and oracle read again (`PostHfNotImproved`,
//!   `PostHfBelowTrigger`). The mirror is exact for Blend v2.0.0, so the
//!   post-condition is the backstop for a divergence between the mirror and
//!   the pool, not the primary check.
//!
//! Every successful rescue publishes a `rescue` event (`RescueEvent`).
//!
//! Donation tolerance: a rescue limited by the cap or by the account's reserve
//! is accepted at any amount in `[max - tolerance, max]`, where
//! `tolerance = max(max / 1000, 1 stroop)`. Without it, anyone could send the
//! account one stroop of the debt asset between the keeper's simulation and
//! inclusion, move `balance - fee` and so `max`, and turn the keeper's pinned
//! `amount == max` into `RescueTooSmall`. A donation above 0.1% still forces a
//! rebuild; it costs the attacker that amount, and it goes to the owner.
//!
//! The fee bound is taken on `min(amount, owed)`: Blend refunds an over-repay
//! (pool/src/pool/actions.rs:426-431), so the fee never pays for debt that did
//! not exist. `RescueReport.repaid` is what Blend actually repaid, the debt
//! before minus the debt after, in debt asset units.
//!
//! TTL: `register` and every `rescue` extend the guard's instance and code,
//! the account's registration entry, and the account's and the delegate's
//! code, each to `TTL_EXTEND_TO` once its TTL is below `TTL_THRESHOLD`. The
//! delegate extends its own instance in `arm`, the account in `__check_auth`.

pub mod fee;
pub mod health;

use health::{HealthError, Positions, Prices, ReserveState, SCALAR_7};
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token::TokenClient,
    vec, Address, Env, Executable,
};

/// Blend v2.0.0 pool interface and types, generated from the vendored wasm spec.
#[allow(clippy::too_many_arguments)]
pub mod blend {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/pool_v2.0.0.wasm");
}

/// The two SEP-40 calls Blend's pool makes (pool/src/pool/pool.rs:106-107, 123-125).
#[contractclient(name = "OracleClient")]
pub trait Oracle {
    fn decimals(env: Env) -> u32;
    fn lastprice(env: Env, asset: blend::Asset) -> Option<blend::PriceData>;
}

#[contractclient(name = "RescueDelegateClient")]
pub trait RescueDelegateApi {
    fn arm(env: Env, account: Address, amount: i128, fee: i128, keeper: Address);
}

/// Blend v2 RequestType::Repay (pool/src/pool/actions.rs:29).
pub const REQUEST_REPAY: u32 = 5;
/// Blend v2 RequestType::DeleteLiquidationAuction (pool/src/pool/actions.rs:33).
/// Blend ignores the request's address and amount (actions.rs:268, "request
/// object is ignored besides type"); amount must still be >= 0 (actions.rs:140).
/// The guard sends `address = account, amount = 0`, the shape the rescue
/// delegate accepts.
pub const REQUEST_DELETE_LIQUIDATION_AUCTION: u32 = 9;
/// Blend v2 AuctionType::UserLiquidation (pool/src/auctions/auction.rs:19-20).
pub const AUCTION_USER_LIQUIDATION: u32 = 0;
/// Request 9 is refused for pool status > 1 (pool/src/pool/pool.rs:75-81,
/// `InvalidPoolStatus`).
const MAX_STATUS_FOR_DELETE: u32 = 1;
/// Blend rejects prices older than this (pool/src/pool/pool.rs:126).
const MAX_PRICE_AGE: u64 = 24 * 60 * 60;
/// Most reserves a single account position may touch in this spike.
const MAX_RES: usize = 8;
/// Upward refinement steps (1 stroop each) after the closed-form repay estimate.
const REFINE_STEPS: u32 = 16;
/// A keeper may repay up to needed_to_target * (1 + NEEDED_SLACK_BPS / 10000).
/// 100 bps = 1%: absorbs drift between the keeper's quote and inclusion while
/// keeping an over-repay bounded.
pub const NEEDED_SLACK_BPS: i128 = 100;
/// `quote` suggests this share of the current max fee (see `RescueQuote`).
pub const SUGGESTED_FEE_PCT: i128 = 90;
/// A rescue limited by cap or balance may use `max - max / DONATION_TOLERANCE_DIV`
/// (at least 1 stroop below max) up to `max`: 0.1%.
pub const DONATION_TOLERANCE_DIV: i128 = 1000;
/// Bounds `register` enforces: trigger in (1.0000100, 1.5], target in (trigger, 2.0].
pub const MAX_TRIGGER: i128 = 1_5000000;
pub const MAX_TARGET: i128 = 2_0000000;

/// Testnet ledgers close every 5 s: 17,280 a day.
pub const LEDGERS_PER_DAY: u32 = 17_280;
/// The network's maximum entry TTL, `StateArchivalSettings.maxEntryTtl` from
/// `CONFIG_SETTING_STATE_ARCHIVAL`: 3,110,400 ledgers (180 days) on testnet,
/// read with getLedgerEntries at ledger 6,423,093 (protocol 30).
pub const MAX_ENTRY_TTL: u32 = 3_110_400;
/// An entry may live until `sequence + max_entry_ttl - 1` (soroban-env-host
/// 30.0.1 ledger_info.rs:25-30), so the largest `extend_to` is one below the
/// max. From protocol 29 a larger `extend_to` is clamped to the max anyway
/// (soroban-sdk 30.0.0 storage.rs:404-409).
pub const TTL_EXTEND_TO: u32 = MAX_ENTRY_TTL - 1;
/// Extend only when the TTL has dropped a week below the max, so a rescue
/// right after the keeper's daily TTL pass writes no rent.
pub const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - 7 * LEDGERS_PER_DAY;

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GuardConfig {
    pub pool: Address,
    pub oracle: Address,
    pub debt_asset: Address,
    pub rescue_delegate: Address,
}

/// Per account. `trigger` and `target` are HF with 7 decimals; `cap` is in debt asset units.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountConfig {
    pub trigger: i128,
    pub target: i128,
    pub cap: i128,
}

/// Read-only helper for keepers. HF values with 7 decimals.
///
/// - `needed_amount`: repay that brings HF to the account's target (uncapped).
/// - `amount`: suggested repay, min(needed_amount, cap, what the balance can pay
///   including `max_fee`).
/// - `fee_bps`, `max_fee`: the curve at the HF measured now, and the largest fee
///   `rescue` would accept for `amount` right now.
/// - `suggested_fee`: `SUGGESTED_FEE_PCT` (90%) of `max_fee`, rounded down.
///
/// Why bid under the max: the keeper's auth entry pins the fee it names, and
/// `rescue` re-checks it against `amount * fee_bps(hf_now) / 10000` at inclusion.
/// A price downtick lowers HF and raises that bound, so any bid survives it. A
/// price uptick raises HF and lowers the bound; a bid at the old `max_fee` is
/// then refused (`FeeAboveBound`), while a bid with headroom still clears.
/// The headroom is 10% of the current bps, so it shrinks toward the trigger.
/// With the default curve (175 bps over trigger minus 1.0000100) and trigger
/// 1.05: at HF 1.019 (132 bps) it absorbs about a 0.36% collateral price uptick;
/// near the trigger (25 bps) only about 0.07%. An uptick that lifts HF to the
/// trigger ends the rescue anyway (`HfAboveTrigger`).
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RescueQuote {
    pub hf: i128,
    pub needed_amount: i128,
    pub amount: i128,
    pub fee_bps: i128,
    pub max_fee: i128,
    pub suggested_fee: i128,
    pub hf_after: i128,
}

/// HF values with 7 decimals.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RescueReport {
    pub hf_before: i128,
    pub hf_after: i128,
    pub repaid: i128,
    pub fee_bps: i128,
    pub fee: i128,
}

/// Published by every successful `rescue`. Topics: `"rescue"`, account, keeper.
/// HF values with 7 decimals. `auction_cancelled` is true when the submit
/// carried request 9 and deleted a live liquidation auction.
#[contractevent(topics = ["rescue"])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RescueEvent {
    #[topic]
    pub account: Address,
    #[topic]
    pub keeper: Address,
    pub amount: i128,
    pub fee: i128,
    pub hf_before: i128,
    pub hf_after: i128,
    pub auction_cancelled: bool,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum GuardError {
    NotRegistered = 301,
    HfAboveTrigger = 302,
    NoDebt = 303,
    StalePrice = 304,
    NothingToRepay = 305,
    TooManyPositions = 306,
    /// No longer returned: `register` reports its bounds as 323-325. The code
    /// stays reserved so older error tables keep meaning the same thing.
    BadConfig = 307,
    MissingPrice = 308,
    NonPositiveAmount = 309,
    AboveCap = 310,
    InsufficientBalance = 311,
    AboveNeeded = 312,
    MathOverflow = 313,
    MathDivByZero = 314,
    NegativeFee = 315,
    FeeAboveBound = 316,
    /// Pre-check: the mirror predicts HF after the repay is not above HF before,
    /// or is below the trigger while `amount` is less than the most this
    /// rescue may use. Nothing was armed or called.
    RescueTooSmall = 317,
    /// Post-condition: live HF after the submit is not above HF before.
    PostHfNotImproved = 318,
    /// Post-condition: live HF after the submit is below the trigger while
    /// `amount` is less than the most this rescue may use.
    PostHfBelowTrigger = 319,
    /// A liquidation auction is live but the pool status forbids request 9.
    AuctionDeleteNotAllowed = 320,
    /// A liquidation auction is live and the account's collateral is below the
    /// pool's `min_collateral`, so Blend's final check would refuse request 9.
    BelowMinCollateral = 321,
    /// A liquidation auction is live and the predicted HF after the repay is
    /// below 1.0000100, so Blend's final check would refuse request 9
    /// (submit.rs:186-191, InvalidHf 1205).
    BelowBlendHfFloor = 322,
    /// register: trigger <= 1.0000100 or > 1.5.
    TriggerOutOfRange = 323,
    /// register: target <= trigger or > 2.0.
    TargetOutOfRange = 324,
    /// register: cap <= 0.
    CapNotPositive = 325,
}

impl From<HealthError> for GuardError {
    fn from(e: HealthError) -> Self {
        match e {
            HealthError::Overflow => GuardError::MathOverflow,
            HealthError::DivByZero => GuardError::MathDivByZero,
            HealthError::MissingPrice => GuardError::MissingPrice,
        }
    }
}

/// Internal helper alias only. Contract fns spell out `Result<_, GuardError>`:
/// `#[contractimpl]` recognizes `Result` by name, and an alias makes the
/// generated client and spec treat the return as a plain value.
type GResult<T> = Result<T, GuardError>;

#[contracttype]
enum Key {
    Config,
    Account(Address),
}

#[contract]
pub struct Guard;

#[contractimpl]
impl Guard {
    /// The oracle is read from the pool (`get_config().oracle`, Blend v2.0.0
    /// pool/src/contract.rs `get_config`), never passed in, so the guard prices
    /// positions with exactly the oracle the pool liquidates on.
    pub fn __constructor(env: Env, pool: Address, debt_asset: Address, rescue_delegate: Address) {
        let oracle = blend::Client::new(&env, &pool).get_config().oracle;
        env.storage()
            .instance()
            .set(&Key::Config, &GuardConfig { pool, oracle, debt_asset, rescue_delegate });
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// The pool, oracle, debt asset and rescue delegate this guard works with.
    pub fn config(env: Env) -> GuardConfig {
        config(&env)
    }

    /// Account opts in with its trigger, target and per-rescue cap. The cap
    /// applies to each rescue, not to an episode: a loan that keeps falling can
    /// be rescued again, each time up to the cap, until its reserve runs out.
    pub fn register(env: Env, account: Address, trigger: i128, target: i128, cap: i128) -> Result<(), GuardError> {
        account.require_auth();
        if trigger <= fee::HF_FLOOR || trigger > MAX_TRIGGER {
            return Err(GuardError::TriggerOutOfRange);
        }
        if target <= trigger || target > MAX_TARGET {
            return Err(GuardError::TargetOutOfRange);
        }
        if cap <= 0 {
            return Err(GuardError::CapNotPositive);
        }
        env.storage()
            .persistent()
            .set(&Key::Account(account.clone()), &AccountConfig { trigger, target, cap });
        keep_alive(&env, &config(&env), &account);
        Ok(())
    }

    pub fn account_config(env: Env, account: Address) -> Option<AccountConfig> {
        env.storage().persistent().get(&Key::Account(account))
    }

    /// Read-only HF (7 decimals) of any account with a debt in the guard's pool,
    /// registered or not, from live positions and the oracle. Same math as
    /// `rescue`; used by the testnet scripts to show the protected account and
    /// its unprotected twin side by side.
    pub fn health(env: Env, account: Address) -> Result<i128, GuardError> {
        let cfg = config(&env);
        Snapshot::load(&env, &cfg, &account)?.eval(&cfg)?.hf7()
    }

    /// Read-only helper for keepers: needed amount, suggested amount, fee.
    pub fn quote(env: Env, account: Address) -> Result<RescueQuote, GuardError> {
        let cfg = config(&env);
        let acfg = account_cfg(&env, &account)?;
        let snap = Snapshot::load(&env, &cfg, &account)?;
        let ev = snap.eval(&cfg)?;
        let hf7 = ev.hf7()?;
        if hf7 >= acfg.trigger {
            return Err(GuardError::HfAboveTrigger);
        }
        let needed_amount = snap.needed(&ev, &acfg)?;
        let bps = fee::fee_bps(hf7, acfg.trigger);
        let balance = TokenClient::new(&env, &cfg.debt_asset).balance(&account);
        let affordable = max_affordable(balance, bps)?;
        let amount = needed_amount.min(acfg.cap).min(affordable);
        if amount <= 0 {
            return Err(GuardError::NothingToRepay);
        }
        let max_fee = fee::fee_for(amount, bps).ok_or(GuardError::MathOverflow)?;
        let suggested_fee = max_fee.checked_mul(SUGGESTED_FEE_PCT).ok_or(GuardError::MathOverflow)? / 100;
        let hf_after = to7(snap.hf_after_repay(&ev, amount)?, ev.os)?;
        Ok(RescueQuote { hf: hf7, needed_amount, amount, fee_bps: bps, max_fee, suggested_fee, hf_after })
    }

    /// Permissionless conditional rescue with a keeper-chosen amount and a
    /// keeper-named fee. HF is always measured here, never taken from the caller.
    /// Reverts with a typed error unless HF after the rescue, measured from live
    /// positions and the oracle, is above HF before and either at least the
    /// trigger or the result of the largest amount this rescue may use
    /// (min(cap, balance - fee, needed * (1 + NEEDED_SLACK_BPS / 10000))).
    pub fn rescue(env: Env, account: Address, keeper: Address, amount: i128, fee: i128) -> Result<RescueReport, GuardError> {
        let cfg = config(&env);
        let acfg = account_cfg(&env, &account)?;

        // All reads happen before the pool is on the call stack.
        let snap = Snapshot::load(&env, &cfg, &account)?;
        let ev = snap.eval(&cfg)?;
        let hf7 = ev.hf7()?;
        if hf7 >= acfg.trigger {
            return Err(GuardError::HfAboveTrigger);
        }
        if amount <= 0 {
            return Err(GuardError::NonPositiveAmount);
        }
        if amount > acfg.cap {
            return Err(GuardError::AboveCap);
        }
        if fee < 0 {
            return Err(GuardError::NegativeFee);
        }
        // The fee bound comes from HF measured above, from live positions and
        // the oracle, before the pool is on the stack, on min(amount, owed):
        // Blend refunds an over-repay, so the fee never pays for debt that did
        // not exist.
        let bps = fee::fee_bps(hf7, acfg.trigger);
        let max_fee = fee::fee_for(amount.min(ev.owed), bps).ok_or(GuardError::MathOverflow)?;
        if fee > max_fee {
            return Err(GuardError::FeeAboveBound);
        }
        let balance = TokenClient::new(&env, &cfg.debt_asset).balance(&account);
        let total = amount.checked_add(fee).ok_or(GuardError::MathOverflow)?;
        if total > balance {
            return Err(GuardError::InsufficientBalance);
        }
        let needed = snap.needed(&ev, &acfg)?;
        let bound = health::mul_div_down(needed, fee::BPS_DENOM + NEEDED_SLACK_BPS, fee::BPS_DENOM)?;
        if amount > bound {
            return Err(GuardError::AboveNeeded);
        }
        // The most this rescue may use. The checks above make amount <= max;
        // a rescue at the max may land short of the trigger. When the cap or
        // the reserve sets the max, an amount within the donation tolerance
        // below it counts as the max (module doc).
        let max_amount = acfg.cap.min(balance - fee).min(bound);
        let at_max = if max_amount < bound {
            amount >= max_amount - donation_tolerance(max_amount)
        } else {
            amount == max_amount
        };
        // Pre-check with the mirror. A Repay that burns zero dTokens panics in
        // Blend (user.rs:83-86); it shows up here as no HF improvement.
        let predicted = to7(snap.hf_after_repay(&ev, amount)?, ev.os)?;
        if predicted <= hf7 || (predicted < acfg.trigger && !at_max) {
            return Err(GuardError::RescueTooSmall);
        }

        let pool = blend::Client::new(&env, &cfg.pool);
        let mut requests = vec![
            &env,
            blend::Request { request_type: REQUEST_REPAY, address: cfg.debt_asset.clone(), amount },
        ];
        // get_auction panics when there is none (pool/src/contract.rs:580-582,
        // storage.rs:607-616 `unwrap_optimized`); try_ turns that into Err.
        let mut auction_cancelled = false;
        if let Ok(Ok(_)) = pool.try_get_auction(&AUCTION_USER_LIQUIDATION, &account) {
            let pcfg = pool.get_config();
            if pcfg.status > MAX_STATUS_FOR_DELETE {
                return Err(GuardError::AuctionDeleteNotAllowed);
            }
            // Repay leaves collateral unchanged; Blend compares the same
            // effective collateral base (submit.rs:192).
            if ev.c < pcfg.min_collateral {
                return Err(GuardError::BelowMinCollateral);
            }
            // Blend's final check, HF >= 1.0000100 (submit.rs:186-191). Only a
            // rescue at the max can get here below the trigger.
            if predicted < fee::HF_FLOOR {
                return Err(GuardError::BelowBlendHfFloor);
            }
            requests.push_back(blend::Request {
                request_type: REQUEST_DELETE_LIQUIDATION_AUCTION,
                address: account.clone(),
                amount: 0,
            });
            auction_cancelled = true;
        }

        RescueDelegateClient::new(&env, &cfg.rescue_delegate).arm(&account, &amount, &fee, &keeper);
        pool.submit(&account, &account, &account, &requests);

        // Post-condition on live state. An Err return reverts the whole
        // invocation: the arm, the repay and its token transfer.
        let after = Snapshot::load(&env, &cfg, &account)?;
        let hf_after = after.hf7()?;
        if hf_after <= hf7 {
            return Err(GuardError::PostHfNotImproved);
        }
        if hf_after < acfg.trigger && !at_max {
            return Err(GuardError::PostHfBelowTrigger);
        }

        // What Blend actually repaid: debt before minus debt after.
        let repaid = ev.owed.checked_sub(after.owed(&cfg)?).ok_or(GuardError::MathOverflow)?;

        if fee > 0 {
            TokenClient::new(&env, &cfg.debt_asset).transfer(&account, &keeper, &fee);
        }
        keep_alive(&env, &cfg, &account);
        RescueEvent { account, keeper, amount, fee, hf_before: hf7, hf_after, auction_cancelled }.publish(&env);
        Ok(RescueReport { hf_before: hf7, hf_after, repaid, fee_bps: bps, fee })
    }
}

fn config(env: &Env) -> GuardConfig {
    env.storage().instance().get(&Key::Config).unwrap()
}

/// `max(max / 1000, 1)`: how far below the max a cap- or reserve-limited
/// rescue may land and still count as the max.
fn donation_tolerance(max_amount: i128) -> i128 {
    (max_amount / DONATION_TOLERANCE_DIV).max(1)
}

/// Extends every entry a rescue of `account` depends on to `TTL_EXTEND_TO`
/// once its TTL is below `TTL_THRESHOLD`:
/// - the guard's instance and code (soroban-sdk 30.0.0 storage.rs:615-638,
///   `Instance::extend_ttl` extends the current contract's instance and code);
/// - the account's registration (storage.rs:395-417, `Persistent::extend_ttl`);
/// - the account's and the delegate's code (deploy.rs:374-385,
///   `Deployer::extend_ttl_for_code`), when they are Wasm contracts
///   (address.rs:318-330, `Address::executable`).
///
/// The account extends its own instance in `__check_auth`, the delegate in `arm`.
fn keep_alive(env: &Env, cfg: &GuardConfig, account: &Address) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    env.storage()
        .persistent()
        .extend_ttl(&Key::Account(account.clone()), TTL_THRESHOLD, TTL_EXTEND_TO);
    for c in [account, &cfg.rescue_delegate] {
        if let Some(Executable::Wasm(_)) = c.executable() {
            env.deployer().extend_ttl_for_code(c.clone(), TTL_THRESHOLD, TTL_EXTEND_TO);
        }
    }
}

fn account_cfg(env: &Env, account: &Address) -> GResult<AccountConfig> {
    env.storage()
        .persistent()
        .get(&Key::Account(account.clone()))
        .ok_or(GuardError::NotRegistered)
}

/// Largest `a` with a + fee(a) <= balance.
fn max_affordable(balance: i128, bps: i128) -> GResult<i128> {
    if balance <= 0 {
        return Ok(0);
    }
    let mut a = health::mul_div_down(balance, fee::BPS_DENOM, fee::BPS_DENOM + bps)?;
    for _ in 0..4 {
        let f = fee::fee_for(a, bps).ok_or(GuardError::MathOverflow)?;
        if a.checked_add(f).ok_or(GuardError::MathOverflow)? <= balance {
            break;
        }
        a -= 1;
    }
    Ok(a)
}

fn to7(hf: i128, oracle_scalar: i128) -> GResult<i128> {
    if hf == i128::MAX {
        Ok(hf)
    } else {
        Ok(health::mul_div_down(hf, SCALAR_7, oracle_scalar)?)
    }
}

/// Everything HF needs, read from Blend and the oracle.
struct Snapshot {
    reserves: [ReserveState; MAX_RES],
    assets: [Option<Address>; MAX_RES],
    n: usize,
    coll: [(u32, i128); MAX_RES],
    nc: usize,
    liab: [(u32, i128); MAX_RES],
    nl: usize,
    prices: [(u32, i128); MAX_RES],
    decimals: u32,
}

/// HF evaluation of a snapshot, plus where the debt sits.
struct Eval {
    /// HF in oracle decimals.
    hf: i128,
    c: i128,
    l: i128,
    os: i128,
    /// Slot of the debt reserve in `Snapshot.reserves`.
    k: usize,
    /// Slot of the debt in `Snapshot.liab`.
    li: usize,
    d: i128,
    owed: i128,
}

impl Eval {
    fn hf7(&self) -> GResult<i128> {
        to7(self.hf, self.os)
    }
}

const EMPTY_RES: ReserveState = ReserveState { index: 0, decimals: 0, c_factor: 0, l_factor: 0, b_rate: 0, d_rate: 0 };

impl Snapshot {
    fn load(env: &Env, cfg: &GuardConfig, account: &Address) -> GResult<Snapshot> {
        let pool = blend::Client::new(env, &cfg.pool);
        let oracle = OracleClient::new(env, &cfg.oracle);
        let positions = pool.get_positions(account);
        let list = pool.get_reserve_list();

        let mut s = Snapshot {
            reserves: [EMPTY_RES; MAX_RES],
            assets: Default::default(),
            n: 0,
            coll: [(0, 0); MAX_RES],
            nc: 0,
            liab: [(0, 0); MAX_RES],
            nl: 0,
            prices: [(0, 0); MAX_RES],
            decimals: oracle.decimals(),
        };
        for (i, b) in positions.collateral.iter() {
            if b > 0 {
                if s.nc >= MAX_RES {
                    return Err(GuardError::TooManyPositions);
                }
                s.coll[s.nc] = (i, b);
                s.nc += 1;
            }
        }
        for (i, d) in positions.liabilities.iter() {
            if d > 0 {
                if s.nl >= MAX_RES {
                    return Err(GuardError::TooManyPositions);
                }
                s.liab[s.nl] = (i, d);
                s.nl += 1;
            }
        }
        let now = env.ledger().timestamp();
        for k in 0..(s.nc + s.nl) {
            let idx = if k < s.nc { s.coll[k].0 } else { s.liab[k - s.nc].0 };
            if s.reserves[..s.n].iter().any(|r| r.index == idx) {
                continue;
            }
            if s.n >= MAX_RES {
                return Err(GuardError::TooManyPositions);
            }
            let asset = list.get(idx).ok_or(GuardError::MissingPrice)?;
            let r = pool.get_reserve(&asset);
            let pd = oracle
                .lastprice(&blend::Asset::Stellar(asset.clone()))
                .ok_or(GuardError::MissingPrice)?;
            if pd.price <= 0 || pd.timestamp.saturating_add(MAX_PRICE_AGE) < now {
                return Err(GuardError::StalePrice);
            }
            s.reserves[s.n] = ReserveState {
                index: r.config.index,
                decimals: r.config.decimals,
                c_factor: r.config.c_factor,
                l_factor: r.config.l_factor,
                b_rate: r.data.b_rate,
                d_rate: r.data.d_rate,
            };
            s.prices[s.n] = (idx, pd.price);
            s.assets[s.n] = Some(asset);
            s.n += 1;
        }
        Ok(s)
    }

    /// What the account owes in the debt asset, 0 when the debt is gone.
    fn owed(&self, cfg: &GuardConfig) -> GResult<i128> {
        let Some(k) = (0..self.n).find(|&k| self.assets[k].as_ref() == Some(&cfg.debt_asset)) else {
            return Ok(0);
        };
        match self.liab[..self.nl].iter().find(|(i, _)| *i == self.reserves[k].index) {
            Some(&(_, d)) => Ok(health::asset_from_d_tokens(d, &self.reserves[k])?),
            None => Ok(0),
        }
    }

    /// Live HF (7 decimals) of every position, `i128::MAX` with no liabilities
    /// left (a full repay removes the debt entry, user.rs:91-92).
    fn hf7(&self) -> GResult<i128> {
        let hf = health::health_factor(self.positions(&self.liab[..self.nl]), &self.reserves[..self.n], self.prices())?;
        to7(hf, health::pow10(self.decimals)?)
    }

    fn prices(&self) -> Prices<'_> {
        Prices { decimals: self.decimals, by_index: &self.prices[..self.n] }
    }

    fn positions<'a>(&'a self, liab: &'a [(u32, i128)]) -> Positions<'a> {
        Positions { collateral: &self.coll[..self.nc], liabilities: liab }
    }

    fn eval(&self, cfg: &GuardConfig) -> GResult<Eval> {
        let os = health::pow10(self.decimals)?;
        let (c, l) = health::effective_totals(self.positions(&self.liab[..self.nl]), &self.reserves[..self.n], self.prices())?;
        if l == 0 {
            return Err(GuardError::NoDebt);
        }
        let hf = health::mul_div_down(c, os, l)?;
        let k = (0..self.n)
            .find(|&k| self.assets[k].as_ref() == Some(&cfg.debt_asset))
            .ok_or(GuardError::NoDebt)?;
        let li = (0..self.nl)
            .find(|&j| self.liab[j].0 == self.reserves[k].index)
            .ok_or(GuardError::NoDebt)?;
        let d = self.liab[li].1;
        let owed = health::asset_from_d_tokens(d, &self.reserves[k])?;
        Ok(Eval { hf, c, l, os, k, li, d, owed })
    }

    /// HF (oracle decimals) after a Repay of `r` of the debt asset.
    fn hf_after_repay(&self, ev: &Eval, r: i128) -> GResult<i128> {
        let mut liab = self.liab;
        let burnt = health::d_tokens_burnt_by_repay(r, &self.reserves[ev.k])?;
        liab[ev.li].1 = ev.d.saturating_sub(burnt).max(0);
        Ok(health::health_factor(self.positions(&liab[..self.nl]), &self.reserves[..self.n], self.prices())?)
    }

    /// Repay that brings HF to the account's target, at most what is owed.
    fn needed(&self, ev: &Eval, acfg: &AccountConfig) -> GResult<i128> {
        let target = health::mul_div_down(acfg.target, ev.os, SCALAR_7)?;
        // Closed form: effective liability giving HF == target, converted back
        // through price, reserve scalar and l_factor (all rounded up).
        let target_l = health::mul_div_down(ev.c, ev.os, target)?;
        let delta = ev.l.checked_sub(target_l).ok_or(GuardError::MathOverflow)?;
        if delta <= 0 {
            return Ok(0);
        }
        let res = &self.reserves[ev.k];
        let price = self.prices[ev.k].1;
        let rscalar = health::pow10(res.decimals)?;
        let eff_asset = health::mul_div_up(delta, rscalar, price)?;
        let estimate = health::mul_div_up(eff_asset, i128::from(res.l_factor), SCALAR_7)?;

        let mut r = estimate.clamp(1, ev.owed.max(1));
        let mut steps = 0;
        while r < ev.owed && steps < REFINE_STEPS && self.hf_after_repay(ev, r)? < target {
            r += 1;
            steps += 1;
        }
        Ok(r)
    }
}
