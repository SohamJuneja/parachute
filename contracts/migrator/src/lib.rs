#![no_std]
//! Parachute migrator: moves a Blend loan from a plain wallet into the
//! wallet's own Parachute account, on the pool of one guard.
//!
//! The plan is computed off-chain (packages/core/src/migrate.ts) and signed as
//! arguments, so the wallet approves exact amounts. Per step i:
//! 1. account: submit(from A, spender A, to A, [SupplyCollateral got, Borrow y_i])
//! 2. wallet:  submit(from W, spender A, to A, [Repay y_i, WithdrawCollateral x_{i+1}])
//!
//! Blend v2.0.0 facts this relies on:
//! - submit requires `spender` and `from` auth (pool/src/contract.rs:460-463);
//! - every submit ends with HF >= 1.0000100 and min_collateral for `from`
//!   (pool/src/pool/submit.rs:186-195), so each step is healthy on its own;
//! - a withdrawal above the position is capped at it (pool/src/pool/actions.rs:371-376);
//! - a repay above the debt is refunded to `to` (pool/src/pool/actions.rs:426-431).
//!
//! Tokens only move between the pool, the wallet and the account: this
//! contract is never `spender` or `to`, keeps no allowance, and fails the
//! whole transaction unless its own balances, the wallet's balances and the
//! account's idle collateral are the same at the end as at the start.
//!
//! A full move (`last_withdraw` None) must leave the wallet with no debt and no
//! collateral in the pool. A chunk (`last_withdraw` Some) must leave both loans
//! at or above `max(min_hf, FLOOR)` by the guard's own health view; a side that
//! owes nothing has no HF and passes.
//!
//! The planner never sends None to a live pool. With None the last supply is
//! whatever the position is worth when the transaction lands, and the
//! account's auth, recorded in simulation with exact arguments, no longer
//! matches once the collateral's b_rate has moved (Blend TestnetV2, 2026-12-26).
//! It closes with Some(x) instead, a few stroops under the position, and the
//! wallet then withdraws that dust in a transaction of its own.

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token::TokenClient, vec,
    Address, BytesN, Env, Map, Vec,
};

// Blend v2.0.0 request types (pool/src/pool/actions.rs:23-34).
const SUPPLY_COLLATERAL: u32 = 2;
const WITHDRAW_COLLATERAL: u32 = 3;
const BORROW: u32 = 4;
const REPAY: u32 = 5;
/// "Everything": Blend caps a withdrawal at the position. Small enough that
/// Blend's fixed-point conversion (amount x 1e12) cannot overflow i128.
const ALL: i128 = i64::MAX as i128;

/// The lowest HF (7 decimals) a chunk may leave either loan at.
pub const FLOOR: i128 = 1_0100000;
/// Steps per transaction. Each step emits about 1,680 bytes of contract events
/// (two pool events and two SAC transfers per submit, two submits per step), and
/// the network caps a transaction's events at 16,384 bytes
/// (CONFIG_SETTING_CONTRACT_EVENTS_V0 txMaxContractEventsSizeBytes, testnet and
/// mainnet). 9 steps measured 16,076 bytes on testnet; 8 leaves room for this
/// contract's own event. tests/migrate.rs steps_per_call_stay_under_the_events_cap
/// pins it.
pub const MAX_STEPS: u32 = 8;

/// Same TTL policy as the account and the guard (contracts/account/src/lib.rs).
pub const MAX_ENTRY_TTL: u32 = 3_110_400;
pub const TTL_EXTEND_TO: u32 = MAX_ENTRY_TTL - 1;
pub const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - 7 * 17_280;

#[contracttype]
#[derive(Clone)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Positions {
    pub liabilities: Map<u32, i128>,
    pub collateral: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Step {
    /// collateral the wallet withdraws to the account before this step
    pub withdraw: i128,
    /// debt asset the account borrows, then pays into the wallet's repay
    pub borrow: i128,
}

/// The guard's GuardConfig (contracts/guard/src/lib.rs), field for field.
#[contracttype]
#[derive(Clone, Debug)]
pub struct GuardConfig {
    pub pool: Address,
    pub oracle: Address,
    pub debt_asset: Address,
    pub rescue_delegate: Address,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigratorConfig {
    pub guard: Address,
    pub pool: Address,
    pub debt_asset: Address,
}

#[contracttype]
enum Key {
    Config,
}

#[contractclient(name = "PoolClient")]
pub trait Pool {
    fn submit(e: Env, from: Address, spender: Address, to: Address, requests: Vec<Request>) -> Positions;
    fn get_positions(e: Env, address: Address) -> Positions;
}

#[contractclient(name = "GuardClient")]
pub trait GuardView {
    fn config(e: Env) -> GuardConfig;
    fn health(e: Env, account: Address) -> i128;
}

#[contractclient(name = "AccountClient")]
pub trait ParachuteAccount {
    fn owner(e: Env) -> Address;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum MigrateError {
    /// the account's owner is not the wallet
    NotOwner = 601,
    /// a step amount, own_repay, last_withdraw or min_hf is out of range
    BadAmount = 602,
    /// a full move left debt or collateral in the wallet's pool position
    WalletNotEmpty = 603,
    /// the migrator's or the wallet's balances, or the account's idle collateral, changed
    BalanceChanged = 604,
    /// more than MAX_STEPS steps
    TooManySteps = 605,
    /// a chunk left the wallet or the account under max(min_hf, FLOOR)
    EndHfTooLow = 606,
    /// wallet and account are the same address, or collateral is the debt asset
    SameAddress = 607,
    /// `account` is not the contract the wallet deployed with `salt`
    NotWalletsAccount = 608,
}

/// One per migrate call.
#[contractevent(topics = ["migrate"])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigrateEvent {
    #[topic]
    pub wallet: Address,
    #[topic]
    pub account: Address,
    pub steps: u32,
    /// true: the wallet's loan is gone; false: one chunk of it moved
    pub full: bool,
    /// collateral supplied into the account in this call
    pub collateral: i128,
    /// debt asset borrowed by the account in this call (steps and own_repay)
    pub borrowed: i128,
}

fn r(address: &Address, request_type: u32, amount: i128) -> Request {
    Request { request_type, address: address.clone(), amount }
}

fn keep_alive(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[contract]
pub struct Migrator;

#[contractimpl]
impl Migrator {
    /// Binds the migrator to one guard: its pool and debt asset come from the
    /// guard's config, and chunks are checked with the guard's health view.
    pub fn __constructor(env: Env, guard: Address) {
        let g = GuardClient::new(&env, &guard).config();
        env.storage()
            .instance()
            .set(&Key::Config, &MigratorConfig { guard, pool: g.pool, debt_asset: g.debt_asset });
        keep_alive(&env);
    }

    pub fn config(env: Env) -> MigratorConfig {
        env.storage().instance().get(&Key::Config).unwrap()
    }

    /// Moves the wallet's `collateral` position and debt-asset liability into
    /// `account`: the contract the wallet deployed with `salt`, which the
    /// wallet must own.
    ///
    /// - `own_repay`: debt the wallet repays from its own balance first; the
    ///   account borrows the same amount back to the wallet at the end.
    /// - `steps`: at most MAX_STEPS.
    /// - `last_withdraw`: what the wallet withdraws after the last step. None
    ///   moves everything; Some(x) moves one chunk (the closing one repays
    ///   all the debt and leaves dust).
    /// - `min_hf`: for a chunk, both loans must end at or above
    ///   max(min_hf, FLOOR), a side with no debt excepted; for a full move,
    ///   the account must end at or above min_hf when it is above zero.
    #[allow(clippy::too_many_arguments)]
    pub fn migrate(
        env: Env,
        wallet: Address,
        account: Address,
        salt: BytesN<32>,
        collateral: Address,
        own_repay: i128,
        steps: Vec<Step>,
        last_withdraw: Option<i128>,
        min_hf: i128,
    ) -> Result<Positions, MigrateError> {
        // Order matters. The account's __check_auth calls
        // owner.require_auth_for_args((payload,)) on the wallet. Once the
        // wallet's own entry is active, the host only lets a further wallet
        // require_auth match inside that entry's tree, not as a new root
        // (soroban-env-host 30.0.1 src/auth.rs:1267-1283), and simulation never
        // records the __check_auth node. Authenticating the account first lets
        // the owner's separate __check_auth entry match as a root.
        account.require_auth();
        wallet.require_auth();
        keep_alive(&env);

        let cfg = Self::config(env.clone());
        let debt = cfg.debt_asset.clone();
        if wallet == account || collateral == debt {
            return Err(MigrateError::SameAddress);
        }
        // The account must be the contract the wallet itself deployed with
        // `salt` (createContract with the wallet as deployer; packages/core
        // deployPlan). A look-alike contract whose owner() names the wallet
        // could take the loan and let its maker withdraw; only the wallet can
        // deploy at this address, so it is checked before any call to it.
        if env.deployer().with_address(wallet.clone(), salt).deployed_address() != account {
            return Err(MigrateError::NotWalletsAccount);
        }
        if AccountClient::new(&env, &account).owner() != wallet {
            return Err(MigrateError::NotOwner);
        }
        if steps.len() > MAX_STEPS {
            return Err(MigrateError::TooManySteps);
        }
        if own_repay < 0
            || min_hf < 0
            || steps.iter().any(|s| s.withdraw <= 0 || s.borrow <= 0)
            || last_withdraw.is_some_and(|x| x <= 0 || x >= ALL)
        {
            return Err(MigrateError::BadAmount);
        }

        let me = env.current_contract_address();
        let ctok = TokenClient::new(&env, &collateral);
        let dtok = TokenClient::new(&env, &debt);
        let before = [ctok.balance(&me), dtok.balance(&me), ctok.balance(&wallet), dtok.balance(&wallet)];
        let base = ctok.balance(&account);
        let p = PoolClient::new(&env, &cfg.pool);
        let mut supplied: i128 = 0;
        let mut borrowed: i128 = own_repay;

        // pass 0: the wallet's own repay, and the first slice to the account
        let tail = last_withdraw.unwrap_or(ALL);
        let first = steps.get(0).map(|s| s.withdraw).unwrap_or(tail);
        let mut reqs = vec![&env];
        if own_repay > 0 {
            reqs.push_back(r(&debt, REPAY, own_repay));
        }
        reqs.push_back(r(&collateral, WITHDRAW_COLLATERAL, first));
        p.submit(&wallet, &wallet, &account, &reqs);

        for i in 0..steps.len() {
            let s = steps.get_unchecked(i);
            let got = ctok.balance(&account) - base;
            supplied += got;
            borrowed += s.borrow;
            p.submit(
                &account,
                &account,
                &account,
                &vec![&env, r(&collateral, SUPPLY_COLLATERAL, got), r(&debt, BORROW, s.borrow)],
            );
            let next = steps.get(i + 1).map(|n| n.withdraw).unwrap_or(tail);
            p.submit(
                &wallet,
                &account,
                &account,
                &vec![&env, r(&debt, REPAY, s.borrow), r(&collateral, WITHDRAW_COLLATERAL, next)],
            );
        }

        // last: the rest of this call's collateral, and the wallet's own repay back to it
        let got = ctok.balance(&account) - base;
        supplied += got;
        let mut reqs = vec![&env, r(&collateral, SUPPLY_COLLATERAL, got)];
        if own_repay > 0 {
            reqs.push_back(r(&debt, BORROW, own_repay));
        }
        let pos = p.submit(&account, &account, &wallet, &reqs);

        let after = [ctok.balance(&me), dtok.balance(&me), ctok.balance(&wallet), dtok.balance(&wallet)];
        if after != before || ctok.balance(&account) != base {
            return Err(MigrateError::BalanceChanged);
        }
        let g = GuardClient::new(&env, &cfg.guard);
        let wp = p.get_positions(&wallet);
        if last_withdraw.is_none() {
            if !wp.liabilities.is_empty() || !wp.collateral.is_empty() {
                return Err(MigrateError::WalletNotEmpty);
            }
            if min_hf > 0 && g.health(&account) < min_hf {
                return Err(MigrateError::EndHfTooLow);
            }
        } else {
            // A side that owes nothing cannot be liquidated and has no HF (the
            // guard's health view refuses it with NoDebt). That is how the
            // closing call leaves the wallet: debt repaid, a named last
            // withdrawal, dust the wallet then collects itself. Naming it keeps
            // every amount the account authorizes fixed at simulation; a
            // withdraw-all would supply whatever the position is worth at the
            // landing ledger and no longer match the account's auth wherever
            // the collateral earns interest.
            let need = if min_hf > FLOOR { min_hf } else { FLOOR };
            let ap = p.get_positions(&account);
            if (!wp.liabilities.is_empty() && g.health(&wallet) < need) || (!ap.liabilities.is_empty() && g.health(&account) < need) {
                return Err(MigrateError::EndHfTooLow);
            }
        }

        // full: the wallet owes the pool nothing after this call
        let full = wp.liabilities.is_empty();
        MigrateEvent { wallet, account, steps: steps.len(), full, collateral: supplied, borrowed }.publish(&env);
        Ok(pos)
    }
}
