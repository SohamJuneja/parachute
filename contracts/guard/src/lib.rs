#![no_std]
//! Guard (spike): conditional rescue of a Parachute account's Blend debt.
//!
//! `rescue(account)` is permissionless (any keeper). Before the pool is on the
//! call stack it reads Blend positions and reserves plus the SEP-40 oracle,
//! computes HF with `health` (a pure mirror of Blend's math), and refuses with a
//! typed error unless HF < the account's trigger. It then sizes a repay that
//! brings HF to the account's target (capped by the account's debt asset
//! balance and the per-rescue cap), arms the rescue delegate for exactly that
//! amount, and calls `pool.submit(account, account, account, [Repay])`. The
//! account's auth for that submit is delegated to the rescue delegate, which
//! only approves an armed repay of that shape.

pub mod health;

use health::{Positions, Prices, ReserveState, SCALAR_7};
use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error,
    token::TokenClient, vec, Address, Env,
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
    fn arm(env: Env, account: Address, amount: i128);
}

/// Blend v2 RequestType::Repay (pool/src/pool/actions.rs:29).
const REQUEST_REPAY: u32 = 5;
/// Blend rejects prices older than this (pool/src/pool/pool.rs:126).
const MAX_PRICE_AGE: u64 = 24 * 60 * 60;
/// Most reserves a single account position may touch in this spike.
const MAX_RES: usize = 8;
/// Upward refinement steps (1 stroop each) after the closed-form repay estimate.
const REFINE_STEPS: u32 = 16;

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

/// HF values with 7 decimals.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RescueQuote {
    pub hf: i128,
    pub repay: i128,
    pub hf_after: i128,
}

/// HF values with 7 decimals.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RescueReport {
    pub hf_before: i128,
    pub hf_after: i128,
    pub repaid: i128,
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
}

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
        if trigger < SCALAR_7 || target <= trigger || cap <= 0 {
            return Err(GuardError::BadConfig);
        }
        let key = Key::Account(account);
        env.storage().persistent().set(&key, &AccountConfig { trigger, target, cap });
        Ok(())
    }

    pub fn account_config(env: Env, account: Address) -> Option<AccountConfig> {
        env.storage().persistent().get(&Key::Account(account))
    }

    /// What `rescue` would do now. Keepers use this to build the auth entry.
    pub fn quote(env: Env, account: Address) -> Result<RescueQuote, GuardError> {
        let cfg = config(&env);
        let acfg = account_cfg(&env, &account)?;
        let snap = Snapshot::load(&env, &cfg, &account)?;
        snap.quote(&env, &cfg, &acfg, &account)
    }

    /// Permissionless conditional rescue.
    pub fn rescue(env: Env, account: Address) -> Result<RescueReport, GuardError> {
        let cfg = config(&env);
        let acfg = account_cfg(&env, &account)?;

        // All reads happen before the pool is on the call stack.
        let snap = Snapshot::load(&env, &cfg, &account)?;
        let q = snap.quote(&env, &cfg, &acfg, &account)?;

        RescueDelegateClient::new(&env, &cfg.rescue_delegate).arm(&account, &q.repay);
        blend::Client::new(&env, &cfg.pool).submit(
            &account,
            &account,
            &account,
            &vec![
                &env,
                blend::Request { request_type: REQUEST_REPAY, address: cfg.debt_asset.clone(), amount: q.repay },
            ],
        );

        let after = Snapshot::load(&env, &cfg, &account)?;
        let hf_after = after.hf7();
        Ok(RescueReport { hf_before: q.hf, hf_after, repaid: q.repay })
    }
}

fn config(env: &Env) -> GuardConfig {
    env.storage().instance().get(&Key::Config).unwrap()
}

fn account_cfg(env: &Env, account: &Address) -> Result<AccountConfig, GuardError> {
    env.storage()
        .persistent()
        .get(&Key::Account(account.clone()))
        .ok_or(GuardError::NotRegistered)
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

const EMPTY_RES: ReserveState = ReserveState { index: 0, decimals: 0, c_factor: 0, l_factor: 0, b_rate: 0, d_rate: 0 };

impl Snapshot {
    fn load(env: &Env, cfg: &GuardConfig, account: &Address) -> Result<Snapshot, GuardError> {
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
                s.coll[s.nc] = (i, b);
                s.nc += 1;
                if s.nc >= MAX_RES { return Err(GuardError::TooManyPositions); }
            }
        }
        for (i, d) in positions.liabilities.iter() {
            if d > 0 {
                s.liab[s.nl] = (i, d);
                s.nl += 1;
                if s.nl >= MAX_RES { return Err(GuardError::TooManyPositions); }
            }
        }
        let now = env.ledger().timestamp();
        for k in 0..(s.nc + s.nl) {
            let idx = if k < s.nc { s.coll[k].0 } else { s.liab[k - s.nc].0 };
            if s.reserves[..s.n].iter().any(|r| r.index == idx) {
                continue;
            }
            if s.n >= MAX_RES { return Err(GuardError::TooManyPositions); }
            let asset = list.get(idx).ok_or(GuardError::MissingPrice)?;
            let r = pool.get_reserve(&asset);
            let pd = oracle
                .lastprice(&blend::Asset::Stellar(asset.clone()))
                .ok_or(GuardError::MissingPrice)?;
            if pd.price <= 0 || pd.timestamp + MAX_PRICE_AGE < now {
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

    fn hf_with_liab(&self, liab: &[(u32, i128)]) -> i128 {
        health::health_factor(
            Positions { collateral: &self.coll[..self.nc], liabilities: liab },
            &self.reserves[..self.n],
            self.prices(),
        )
    }

    fn oracle_scalar(&self) -> i128 {
        10i128.pow(self.decimals)
    }

    /// HF with 7 decimals (i128::MAX when there is no debt).
    fn hf7(&self) -> i128 {
        to7(self.hf_with_liab(&self.liab[..self.nl]), self.oracle_scalar())
    }

    fn quote(&self, env: &Env, cfg: &GuardConfig, acfg: &AccountConfig, account: &Address) -> Result<RescueQuote, GuardError> {
        let os = self.oracle_scalar();
        let (c, l) = health::effective_totals(
            Positions { collateral: &self.coll[..self.nc], liabilities: &self.liab[..self.nl] },
            &self.reserves[..self.n],
            self.prices(),
        );
        if l == 0 {
            return Err(GuardError::NoDebt);
        }
        let hf = health::mul_div_down(c, os, l);
        let trigger = health::mul_div_down(acfg.trigger, os, SCALAR_7);
        let target = health::mul_div_down(acfg.target, os, SCALAR_7);
        if hf >= trigger {
            return Err(GuardError::HfAboveTrigger);
        }

        // Debt reserve and the account's dTokens in it.
        let k = (0..self.n)
            .find(|&k| self.assets[k].as_ref() == Some(&cfg.debt_asset))
            .ok_or(GuardError::NoDebt)?;
        let res = self.reserves[k];
        let price = self.prices[k].1;
        let li = (0..self.nl).find(|&j| self.liab[j].0 == res.index).ok_or(GuardError::NoDebt)?;
        let d = self.liab[li].1;

        // Closed form: effective liability that gives HF == target, converted
        // back through price, reserve scalar and l_factor (all rounded up).
        let target_l = health::mul_div_down(c, os, target);
        let delta_eff_base = l - target_l;
        let rscalar = 10i128.pow(res.decimals);
        let eff_asset = health::mul_div_up(delta_eff_base, rscalar, price);
        let estimate = health::mul_div_up(eff_asset, i128::from(res.l_factor), SCALAR_7);

        let balance = TokenClient::new(env, &cfg.debt_asset).balance(account);
        let owed = health::asset_from_d_tokens(d, &res);
        let max = acfg.cap.min(balance).min(owed);
        if max <= 0 {
            return Err(GuardError::NothingToRepay);
        }

        let mut liab = self.liab;
        let hf_after = |r: i128, liab: &mut [(u32, i128); MAX_RES]| {
            liab[li].1 = d - health::d_tokens_burnt_by_repay(r, &res);
            self.hf_with_liab(&liab[..self.nl])
        };
        let mut repay = estimate.clamp(1, max);
        let mut after = hf_after(repay, &mut liab);
        let mut steps = 0;
        while after < target && repay < max && steps < REFINE_STEPS {
            repay += 1;
            after = hf_after(repay, &mut liab);
            steps += 1;
        }
        if repay <= 0 {
            panic_with_error!(env, GuardError::NothingToRepay);
        }
        Ok(RescueQuote { hf: to7(hf, os), repay, hf_after: to7(after, os) })
    }
}

fn to7(hf: i128, oracle_scalar: i128) -> i128 {
    if hf == i128::MAX {
        hf
    } else {
        health::mul_div_down(hf, SCALAR_7, oracle_scalar)
    }
}
