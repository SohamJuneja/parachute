#![no_std]
//! SPIKE (feat/migrate): move a Blend loan from a plain G wallet into the
//! wallet's own Parachute account in one transaction, on one pool.
//!
//! The plan is computed off-chain and signed as arguments, so the wallet
//! approves exact amounts. The loop, per step i:
//! 1. account: submit(from A, spender A, to A, [SupplyCollateral got, Borrow y_i])
//! 2. wallet:  submit(from W, spender A, to A, [Repay y_i, WithdrawCollateral x_{i+1}])
//!
//! Blend v2.0.0 submit requires `spender` and `from` auth
//! (pool/src/contract.rs:460-463), checks HF >= 1.0000100 and min_collateral
//! at the end of each submit (pool/src/pool/submit.rs:186-195), caps a
//! withdrawal at the position (actions.rs:371-376) and refunds an over-repay
//! to `to` (actions.rs:426-431). Tokens only move between the pool, the
//! wallet and the account: this contract is never `spender` or `to`.

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, token::TokenClient, vec, Address, Env, Map,
    Vec,
};

// Blend v2.0.0 request types (pool/src/pool/actions.rs:23-34).
const SUPPLY_COLLATERAL: u32 = 2;
const WITHDRAW_COLLATERAL: u32 = 3;
const BORROW: u32 = 4;
const REPAY: u32 = 5;
/// "Everything": Blend caps a withdrawal at the position. Small enough that
/// Blend's fixed-point conversion (amount x 1e12) cannot overflow i128.
const ALL: i128 = i64::MAX as i128;

#[contracttype]
#[derive(Clone)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone)]
pub struct Positions {
    pub liabilities: Map<u32, i128>,
    pub collateral: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct Step {
    /// collateral the wallet withdraws to the account before this step
    pub withdraw: i128,
    /// debt asset the account borrows, then pays into the wallet's repay
    pub borrow: i128,
}

#[contractclient(name = "PoolClient")]
pub trait Pool {
    fn submit(e: Env, from: Address, spender: Address, to: Address, requests: Vec<Request>) -> Positions;
    fn get_positions(e: Env, address: Address) -> Positions;
}

#[contractclient(name = "GuardClient")]
pub trait GuardView {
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
    NotOwner = 501,
    BadAmount = 502,
    WalletNotEmpty = 503,
    MigratorBalanceChanged = 504,
    TooManySteps = 505,
    EndHfTooLow = 506,
}

pub const MAX_STEPS: u32 = 64;

fn r(env: &Env, request_type: u32, address: &Address, amount: i128) -> Request {
    let _ = env;
    Request { request_type, address: address.clone(), amount }
}

#[contract]
pub struct Migrator;

#[contractimpl]
impl Migrator {
    /// Moves the wallet's `collateral` position and `debt` liability on `pool`
    /// into `account`. `own_repay` is debt the wallet repays from its own
    /// balance first; the account borrows it back to the wallet at the end.
    ///
    /// `last_withdraw` is what the wallet sends after the last step: `None`
    /// moves everything (then the wallet must end with no debt and no
    /// collateral here). `Some(x)` moves one chunk: both loans stay open, and
    /// `guard.health` must read at least `min_hf` for each at the end.
    #[allow(clippy::too_many_arguments)]
    pub fn migrate(
        env: Env,
        wallet: Address,
        account: Address,
        pool: Address,
        collateral: Address,
        debt: Address,
        own_repay: i128,
        steps: Vec<Step>,
        last_withdraw: Option<i128>,
        guard: Address,
        min_hf: i128,
    ) -> Result<Positions, MigrateError> {
        // Order matters. The account's __check_auth calls
        // owner.require_auth_for_args((payload,)) on the wallet. Once the
        // wallet's own entry is active, the host only lets a further wallet
        // require_auth match inside that entry's tree, not as a new root
        // (soroban-env-host 30.0.1 src/auth.rs:1267-1283), and simulation
        // never records the __check_auth node. Authenticating the account
        // first lets the owner's separate __check_auth entry match as a root.
        account.require_auth();
        wallet.require_auth();
        if AccountClient::new(&env, &account).owner() != wallet {
            return Err(MigrateError::NotOwner);
        }
        if steps.len() > MAX_STEPS {
            return Err(MigrateError::TooManySteps);
        }
        if own_repay < 0 || steps.iter().any(|s| s.withdraw <= 0 || s.borrow <= 0) || last_withdraw.is_some_and(|x| x <= 0) {
            return Err(MigrateError::BadAmount);
        }
        let me = env.current_contract_address();
        let ctok = TokenClient::new(&env, &collateral);
        let dtok = TokenClient::new(&env, &debt);
        let (my_c, my_d) = (ctok.balance(&me), dtok.balance(&me));
        let base = ctok.balance(&account);
        let p = PoolClient::new(&env, &pool);

        // pass 0: the wallet's own repay, and the first slice to the account
        let tail = last_withdraw.unwrap_or(ALL);
        let first = steps.get(0).map(|s| s.withdraw).unwrap_or(tail);
        let mut reqs = vec![&env];
        if own_repay > 0 {
            reqs.push_back(r(&env, REPAY, &debt, own_repay));
        }
        reqs.push_back(r(&env, WITHDRAW_COLLATERAL, &collateral, first));
        p.submit(&wallet, &wallet, &account, &reqs);

        for i in 0..steps.len() {
            let s = steps.get_unchecked(i);
            let got = ctok.balance(&account) - base;
            p.submit(
                &account,
                &account,
                &account,
                &vec![&env, r(&env, SUPPLY_COLLATERAL, &collateral, got), r(&env, BORROW, &debt, s.borrow)],
            );
            let next = steps.get(i + 1).map(|n| n.withdraw).unwrap_or(tail);
            p.submit(
                &wallet,
                &account,
                &account,
                &vec![&env, r(&env, REPAY, &debt, s.borrow), r(&env, WITHDRAW_COLLATERAL, &collateral, next)],
            );
        }

        // last: the rest of the collateral, and the wallet's own repay back to it
        let got = ctok.balance(&account) - base;
        let mut reqs = vec![&env, r(&env, SUPPLY_COLLATERAL, &collateral, got)];
        if own_repay > 0 {
            reqs.push_back(r(&env, BORROW, &debt, own_repay));
        }
        let pos = p.submit(&account, &account, &wallet, &reqs);

        if last_withdraw.is_none() {
            let wp = p.get_positions(&wallet);
            if !wp.liabilities.is_empty() || !wp.collateral.is_empty() {
                return Err(MigrateError::WalletNotEmpty);
            }
        } else {
            let g = GuardClient::new(&env, &guard);
            if g.health(&wallet) < min_hf || g.health(&account) < min_hf {
                return Err(MigrateError::EndHfTooLow);
            }
        }
        if ctok.balance(&me) != my_c || dtok.balance(&me) != my_d {
            return Err(MigrateError::MigratorBalanceChanged);
        }
        Ok(pos)
    }
}
