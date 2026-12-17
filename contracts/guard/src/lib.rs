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
//! `pool.submit(account, account, account, [Repay amount])`, and pays the
//! keeper `usdc.transfer(account, keeper, fee)`.

pub mod fee;
pub mod health;

use health::{HealthError, Positions, Prices, ReserveState, SCALAR_7};
use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, token::TokenClient, vec,
    Address, Env,
};

/// Blend v2.0.0 pool interface and types, generated from the vendored wasm spec.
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
const REQUEST_REPAY: u32 = 5;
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
    pub fn __constructor(env: Env, pool: Address, oracle: Address, debt_asset: Address, rescue_delegate: Address) {
        env.storage()
            .instance()
            .set(&Key::Config, &GuardConfig { pool, oracle, debt_asset, rescue_delegate });
    }

    /// Account opts in with its trigger, target and per-rescue cap.
    pub fn register(env: Env, account: Address, trigger: i128, target: i128, cap: i128) -> Result<(), GuardError> {
        account.require_auth();
        if trigger <= fee::HF_FLOOR || target <= trigger || cap <= 0 {
            return Err(GuardError::BadConfig);
        }
        env.storage()
            .persistent()
            .set(&Key::Account(account), &AccountConfig { trigger, target, cap });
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
        // the oracle, before the pool is on the stack.
        let bps = fee::fee_bps(hf7, acfg.trigger);
        let max_fee = fee::fee_for(amount, bps).ok_or(GuardError::MathOverflow)?;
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

        RescueDelegateClient::new(&env, &cfg.rescue_delegate).arm(&account, &amount, &fee, &keeper);
        blend::Client::new(&env, &cfg.pool).submit(
            &account,
            &account,
            &account,
            &vec![
                &env,
                blend::Request { request_type: REQUEST_REPAY, address: cfg.debt_asset.clone(), amount },
            ],
        );
        if fee > 0 {
            TokenClient::new(&env, &cfg.debt_asset).transfer(&account, &keeper, &fee);
        }

        let after = Snapshot::load(&env, &cfg, &account)?;
        let hf_after = after.eval(&cfg)?.hf7()?;
        Ok(RescueReport { hf_before: hf7, hf_after, repaid: amount, fee_bps: bps, fee })
    }
}

fn config(env: &Env) -> GuardConfig {
    env.storage().instance().get(&Key::Config).unwrap()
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
