#![no_std]
//! Rescue delegate (spike).
//!
//! A delegated signer for Parachute accounts. An account forwards its
//! `__check_auth` here via `env.custom_account().delegate_auth(..)` when a keeper
//! attaches this contract as a delegate. An arm, set by the Guard inside
//! `guard.rescue` and valid only in the ledger it was set, authorizes exactly two
//! contexts, each at most once:
//!
//! 1. Repay: `pool.submit(account, account, account, requests)` with its only
//!    sub-invocation `debt_asset.transfer(account, pool, total)`, where
//!    `requests` holds one or more `Repay(debt_asset, amount > 0)` summing to at
//!    most the armed amount, plus at most one
//!    `DeleteLiquidationAuction(address = account, amount = 0)`. Request 9 is
//!    accepted only next to a Repay in the same submit, so a delegated auth can
//!    cancel an auction only while paying the debt down. Blend applies request 9
//!    to `from` (pool/src/pool/actions.rs:267-276) and then requires
//!    HF >= 1.0000100 for the whole submit (pool/src/pool/submit.rs:186-195).
//! 2. Fee:   `debt_asset.transfer(account, keeper, fee)`, exact keeper and exact fee,
//!    only after the repay was authorized.
//!
//! Only the configured Guard can arm (`guard.require_auth()` in `arm`).
//!
//! TTL: `arm` extends this contract's instance and code (`TTL_EXTEND_TO`
//! below `TTL_THRESHOLD`), so every rescue keeps the delegate alive.

use soroban_sdk::{
    auth::{Context, ContractContext, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    panic_with_error, Address, Env, Symbol, TryFromVal, Val, Vec,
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
/// Blend v2 RequestType::DeleteLiquidationAuction (pool/src/pool/actions.rs:33).
pub const REQUEST_DELETE_LIQUIDATION_AUCTION: u32 = 9;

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
    pub fee: i128,
    pub keeper: Address,
    pub ledger: u32,
    pub repay_used: bool,
    pub fee_used: bool,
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
    WrongFeeRecipient = 215,
    FeeMismatch = 216,
    FeeBeforeRepay = 217,
    FeeConsumed = 218,
    /// Request 9 in a submit with no Repay.
    DeleteWithoutRepay = 219,
    /// Request 9 whose address is not the armed account.
    WrongAuctionUser = 220,
    /// More than one request 9 in a submit.
    DuplicateDelete = 221,
}

const ARM_TTL: u32 = 100;

/// The network's maximum entry TTL, `StateArchivalSettings.maxEntryTtl`
/// (`CONFIG_SETTING_STATE_ARCHIVAL`): 3,110,400 ledgers on testnet, read with
/// getLedgerEntries at ledger 6,423,093 (protocol 30). The largest `extend_to`
/// is one below it (soroban-env-host 30.0.1 ledger_info.rs:25-30). Same values
/// as the guard (contracts/guard/src/lib.rs).
pub const MAX_ENTRY_TTL: u32 = 3_110_400;
pub const TTL_EXTEND_TO: u32 = MAX_ENTRY_TTL - 1;
/// Extend once the TTL is a week (7 x 17,280 ledgers) below the max.
pub const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - 7 * 17_280;

#[contract]
pub struct RescueDelegate;

#[contractimpl]
impl RescueDelegate {
    pub fn __constructor(env: Env, guard: Address, pool: Address, debt_asset: Address) {
        env.storage().instance().set(&Key::Config, &Config { guard, pool, debt_asset });
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Arm one repay of up to `amount` and one fee transfer of exactly `fee` to
    /// `keeper`, for `account`, valid in this ledger only.
    pub fn arm(env: Env, account: Address, amount: i128, fee: i128, keeper: Address) {
        let cfg = config(&env);
        cfg.guard.require_auth();
        if amount <= 0 || fee < 0 {
            panic_with_error!(&env, RescueError::NonPositive);
        }
        let arm = Arm {
            amount,
            fee,
            keeper,
            ledger: env.ledger().sequence(),
            repay_used: false,
            fee_used: false,
        };
        let key = Key::Arm(account);
        env.storage().temporary().set(&key, &arm);
        env.storage().temporary().extend_ttl(&key, ARM_TTL, ARM_TTL);
        // The instance (Config) and code: soroban-sdk 30.0.0 storage.rs:615-638.
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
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
        let root = match auth_contexts.get(0) {
            Some(Context::Contract(c)) => c,
            Some(_) => return Err(RescueError::WrongRoot),
            None => return Err(RescueError::NoContext),
        };
        if root.contract == cfg.pool && root.fn_name == Symbol::new(&env, "submit") {
            check_repay(&env, &cfg, &root, &auth_contexts)
        } else if root.contract == cfg.debt_asset && root.fn_name == Symbol::new(&env, "transfer") {
            check_fee(&env, &cfg, &root, &auth_contexts)
        } else {
            Err(RescueError::WrongRoot)
        }
    }
}

/// Context 1: pool.submit(account, account, account, [Repay..]) + its token pull.
fn check_repay(env: &Env, cfg: &Config, root: &ContractContext, contexts: &Vec<Context>) -> Result<(), RescueError> {
    if root.args.len() != 4 {
        return Err(RescueError::WrongRoot);
    }
    let from: Address = arg(env, root, 0)?;
    let spender: Address = arg(env, root, 1)?;
    let to: Address = arg(env, root, 2)?;
    let requests: Vec<Request> = arg(env, root, 3)?;

    // LOAD-BEARING. Blend's submit always requires `spender` auth and, when
    // `from != spender`, also `from` auth (pool/src/contract.rs:459-462). Tokens
    // are pulled from `spender` (pool/src/pool/submit.rs:237-239) and anything the
    // pool pays out, including an over-repay refund (actions.rs:426-431), goes to
    // `to` (submit.rs:242-244). This delegate cannot see which account delegated
    // to it, so it identifies the account by `from` and the arm is keyed on it.
    // If spender or to could differ, a third party (its own account as spender,
    // itself as to) could get the victim's `from` auth approved through the
    // victim's arm: it would consume the victim's one rescue, choose who pays and
    // who receives outflows, and pass Blend's two-auth requirement with an auth it
    // controls. Requiring from == spender == to binds every party to the armed
    // account.
    if from != spender || from != to {
        return Err(RescueError::WrongParties);
    }
    let account = from;

    let key = Key::Arm(account.clone());
    let mut arm: Arm = env.storage().temporary().get(&key).ok_or(RescueError::NotArmed)?;
    if arm.ledger != env.ledger().sequence() {
        return Err(RescueError::ArmStale);
    }
    if arm.repay_used {
        return Err(RescueError::ArmConsumed);
    }

    if requests.is_empty() {
        return Err(RescueError::BadArgs);
    }
    let mut total: i128 = 0;
    let mut repays: u32 = 0;
    let mut delete = false;
    for r in requests.iter() {
        match r.request_type {
            REQUEST_REPAY => {
                if r.address != cfg.debt_asset {
                    return Err(RescueError::WrongAsset);
                }
                if r.amount <= 0 {
                    return Err(RescueError::NonPositive);
                }
                total = total.checked_add(r.amount).ok_or(RescueError::BadArgs)?;
                repays += 1;
            }
            REQUEST_DELETE_LIQUIDATION_AUCTION => {
                if delete {
                    return Err(RescueError::DuplicateDelete);
                }
                // Blend ignores the address and deletes the auction of `from`
                // (actions.rs:268-269). Requiring it to name the account keeps
                // the signed request honest about whose auction it cancels.
                if r.address != account {
                    return Err(RescueError::WrongAuctionUser);
                }
                if r.amount != 0 {
                    return Err(RescueError::BadArgs);
                }
                delete = true;
            }
            _ => return Err(RescueError::WrongRequestType),
        }
    }
    if delete && repays == 0 {
        return Err(RescueError::DeleteWithoutRepay);
    }
    if total > arm.amount {
        return Err(RescueError::OverArmed);
    }

    for i in 1..contexts.len() {
        let c = match contexts.get_unchecked(i) {
            Context::Contract(c) => c,
            _ => return Err(RescueError::UnexpectedContext),
        };
        if c.contract != cfg.debt_asset || c.fn_name != Symbol::new(env, "transfer") || c.args.len() != 3 {
            return Err(RescueError::UnexpectedContext);
        }
        let t_from: Address = arg(env, &c, 0)?;
        let t_to: Address = arg(env, &c, 1)?;
        let t_amount: i128 = arg(env, &c, 2)?;
        if t_from != account || t_to != cfg.pool || t_amount != total {
            return Err(RescueError::BadTransfer);
        }
    }

    arm.repay_used = true;
    env.storage().temporary().set(&key, &arm);
    Ok(())
}

/// Context 2: debt_asset.transfer(account, keeper, fee), nothing nested.
fn check_fee(env: &Env, _cfg: &Config, root: &ContractContext, contexts: &Vec<Context>) -> Result<(), RescueError> {
    if contexts.len() != 1 {
        return Err(RescueError::UnexpectedContext);
    }
    if root.args.len() != 3 {
        return Err(RescueError::BadArgs);
    }
    let account: Address = arg(env, root, 0)?;
    let to: Address = arg(env, root, 1)?;
    let amount: i128 = arg(env, root, 2)?;

    let key = Key::Arm(account);
    let mut arm: Arm = env.storage().temporary().get(&key).ok_or(RescueError::NotArmed)?;
    if arm.ledger != env.ledger().sequence() {
        return Err(RescueError::ArmStale);
    }
    if to != arm.keeper {
        return Err(RescueError::WrongFeeRecipient);
    }
    if arm.fee <= 0 || amount != arm.fee {
        return Err(RescueError::FeeMismatch);
    }
    if arm.fee_used {
        return Err(RescueError::FeeConsumed);
    }
    if !arm.repay_used {
        return Err(RescueError::FeeBeforeRepay);
    }

    arm.fee_used = true;
    env.storage().temporary().set(&key, &arm);
    Ok(())
}

fn config(env: &Env) -> Config {
    env.storage().instance().get(&Key::Config).unwrap()
}

fn arg<T: TryFromVal<Env, Val>>(env: &Env, c: &ContractContext, i: u32) -> Result<T, RescueError> {
    let v = c.args.get(i).ok_or(RescueError::BadArgs)?;
    T::try_from_val(env, &v).map_err(|_| RescueError::BadArgs)
}
