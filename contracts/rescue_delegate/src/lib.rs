#![no_std]
//! Rescue delegate (spike).
//!
//! A delegated signer for Parachute accounts. An account forwards its
//! `__check_auth` here via `env.custom_account().delegate_auth(..)` when a keeper
//! attaches this contract as a delegate. This contract approves only a single,
//! freshly armed Blend repay of the configured debt asset, in the exact shape
//! `pool.submit(account, account, account, [Repay..])`, and burns the arm.
//!
//! Only the configured Guard can arm (`guard.require_auth()` in `arm`).

use soroban_sdk::{
    auth::{Context, ContractContext, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    Address, Env, Symbol, TryFromVal, Val, Vec,
};

/// Blend v2 `Request` (pool/src/pool/actions.rs:14-18). Same field names, so the
/// same ScVal map encoding as the pool's own type.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

/// Blend v2 RequestType::Repay (pool/src/pool/actions.rs:29).
pub const REQUEST_REPAY: u32 = 5;

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub guard: Address,
    pub pool: Address,
    pub debt_asset: Address,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Arm {
    pub amount: i128,
    pub ledger: u32,
    pub consumed: bool,
}

#[contracttype]
enum Key {
    Config,
    Arm(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum RescueError {
    NotArmed = 201,
    ArmStale = 202,
    ArmConsumed = 203,
    NoContext = 204,
    WrongRoot = 205,
    WrongParties = 206,
    WrongRequestType = 207,
    WrongAsset = 208,
    OverArmed = 209,
    BadTransfer = 210,
    UnexpectedContext = 211,
    BadArgs = 212,
    NonPositive = 213,
}

const ARM_TTL: u32 = 100;

#[contract]
pub struct RescueDelegate;

#[contractimpl]
impl RescueDelegate {
    pub fn __constructor(env: Env, guard: Address, pool: Address, debt_asset: Address) {
        env.storage().instance().set(&Key::Config, &Config { guard, pool, debt_asset });
    }

    /// Arm one repay of up to `amount` for `account`, valid in this ledger only.
    pub fn arm(env: Env, account: Address, amount: i128) {
        let cfg = config(&env);
        cfg.guard.require_auth();
        if amount <= 0 {
            soroban_sdk::panic_with_error!(&env, RescueError::NonPositive);
        }
        let arm = Arm { amount, ledger: env.ledger().sequence(), consumed: false };
        let key = Key::Arm(account);
        env.storage().temporary().set(&key, &arm);
        env.storage().temporary().extend_ttl(&key, ARM_TTL, ARM_TTL);
    }

    pub fn get_arm(env: Env, account: Address) -> Option<Arm> {
        env.storage().temporary().get(&Key::Arm(account))
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }
}

#[contractimpl]
impl CustomAccountInterface for RescueDelegate {
    type Signature = ();
    type Error = RescueError;

    fn __check_auth(
        env: Env,
        _signature_payload: Hash<32>,
        _signature: (),
        auth_contexts: Vec<Context>,
    ) -> Result<(), RescueError> {
        let cfg = config(&env);

        // Root context: pool.submit(from, spender, to, requests) on the configured pool.
        let root = match auth_contexts.get(0) {
            Some(Context::Contract(c)) => c,
            Some(_) => return Err(RescueError::WrongRoot),
            None => return Err(RescueError::NoContext),
        };
        if root.contract != cfg.pool || root.fn_name != Symbol::new(&env, "submit") || root.args.len() != 4 {
            return Err(RescueError::WrongRoot);
        }
        let from: Address = arg(&env, &root, 0)?;
        let spender: Address = arg(&env, &root, 1)?;
        let to: Address = arg(&env, &root, 2)?;
        let requests: Vec<Request> = arg(&env, &root, 3)?;
        if from != spender || from != to {
            return Err(RescueError::WrongParties);
        }
        let account = from;

        // Arm: exists, set in this ledger, not consumed.
        let key = Key::Arm(account.clone());
        let mut arm: Arm = env.storage().temporary().get(&key).ok_or(RescueError::NotArmed)?;
        if arm.ledger != env.ledger().sequence() {
            return Err(RescueError::ArmStale);
        }
        if arm.consumed {
            return Err(RescueError::ArmConsumed);
        }

        // Requests: Repay of the debt asset only, positive, total <= armed amount.
        if requests.is_empty() {
            return Err(RescueError::BadArgs);
        }
        let mut total: i128 = 0;
        for r in requests.iter() {
            if r.request_type != REQUEST_REPAY {
                return Err(RescueError::WrongRequestType);
            }
            if r.address != cfg.debt_asset {
                return Err(RescueError::WrongAsset);
            }
            if r.amount <= 0 {
                return Err(RescueError::NonPositive);
            }
            total = total.checked_add(r.amount).ok_or(RescueError::BadArgs)?;
        }
        if total > arm.amount {
            return Err(RescueError::OverArmed);
        }

        // Sub-invocations: only debt_asset.transfer(account, pool, total).
        for i in 1..auth_contexts.len() {
            let c = match auth_contexts.get_unchecked(i) {
                Context::Contract(c) => c,
                _ => return Err(RescueError::UnexpectedContext),
            };
            if c.contract != cfg.debt_asset || c.fn_name != Symbol::new(&env, "transfer") || c.args.len() != 3 {
                return Err(RescueError::UnexpectedContext);
            }
            let t_from: Address = arg(&env, &c, 0)?;
            let t_to: Address = arg(&env, &c, 1)?;
            let t_amount: i128 = arg(&env, &c, 2)?;
            if t_from != account || t_to != cfg.pool || t_amount != total {
                return Err(RescueError::BadTransfer);
            }
        }

        arm.consumed = true;
        env.storage().temporary().set(&key, &arm);
        Ok(())
    }
}

fn config(env: &Env) -> Config {
    env.storage().instance().get(&Key::Config).unwrap()
}

fn arg<T: TryFromVal<Env, Val>>(env: &Env, c: &ContractContext, i: u32) -> Result<T, RescueError> {
    let v = c.args.get(i).ok_or(RescueError::BadArgs)?;
    T::try_from_val(env, &v).map_err(|_| RescueError::BadArgs)
}
