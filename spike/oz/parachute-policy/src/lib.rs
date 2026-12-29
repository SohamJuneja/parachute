#![no_std]
//! Parachute policy for OpenZeppelin smart accounts (spike, OpenZeppelin Contracts for Stellar v0.8.0).
//!
//! It lets the frozen Parachute guard rescue an OZ smart account with no change to the guard, the
//! rescue_delegate or the Parachute account. The OZ account gets two context rules with no signers and
//! this policy alone: `CallContract(pool)` and `CallContract(debt_asset)`. OZ lets a rule without
//! signers authorize a call when every policy on it accepts (packages/accounts/src/smart_account/
//! storage.rs:358-364 `get_validated_context_by_id`, 491-505 `validate_signers_and_policies`; v0.9.0-rc.1
//! policies/mod.rs states it). So the keeper sends an `AuthPayload` with no signers and those two rule
//! ids, and this policy decides.
//!
//! It approves exactly what contracts/rescue_delegate approves, keyed on the same arm. `guard.rescue`
//! arms the delegate (`arm(account, amount, fee, keeper)`, only the guard can, valid in that ledger)
//! before `pool.submit`; this policy reads that arm through the delegate's public `get_arm(account)`.
//! The contexts it accepts, each at most once per ledger per account:
//!
//! 1. Repay: `pool.submit(account, account, account, requests)`, requests one or more
//!    `Repay(debt_asset, amount > 0)` summing to at most the armed amount, plus at most one
//!    `DeleteLiquidationAuction(account, 0)` and only next to a Repay. Same checks and reasons as
//!    rescue_delegate `check_repay` (from == spender == to binds every party to the armed account).
//! 2. The pool's pull inside that submit: `debt_asset.transfer(account, pool, total)`, the exact total.
//! 3. Fee: `debt_asset.transfer(account, keeper, fee)`, the armed keeper and fee, after 1 and 2.
//!
//! The delegate keeps its own `repay_used` and `fee_used`, which only its `__check_auth` sets. An OZ
//! account never runs that, so this policy keeps the same flags in its own storage (`Use`, per account,
//! for the arm's ledger). A rule with this policy is the only way these contexts pass without a
//! signer; every other call still needs the account's own rules.

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, Address, Env,
    Symbol, TryFromVal, Val, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

/// Blend v2 `Request` (pool/src/pool/actions.rs:14-18), as rescue_delegate declares it.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

pub const REQUEST_REPAY: u32 = 5;
pub const REQUEST_DELETE_LIQUIDATION_AUCTION: u32 = 9;

/// rescue_delegate `Arm`, same fields, so the same ScVal map.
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

/// rescue_delegate `Config`.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DelegateConfig {
    pub guard: Address,
    pub pool: Address,
    pub debt_asset: Address,
}

/// The two read-only functions of the frozen rescue_delegate this policy calls.
#[contractclient(name = "RescueDelegateClient")]
pub trait RescueDelegateView {
    fn get_arm(env: Env, account: Address) -> Option<Arm>;
    fn config(env: Env) -> DelegateConfig;
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub delegate: Address,
    pub pool: Address,
    pub debt_asset: Address,
}

/// What this account used of the arm in `ledger`.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Use {
    pub ledger: u32,
    pub repay_used: bool,
    /// The submit's total until the pool's pull has been approved.
    pub pull_pending: i128,
    pub fee_used: bool,
}

#[contracttype]
enum Key {
    Config,
    Installed(Address, u32),
    Use(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PolicyError {
    NotInstalled = 701,
    NotArmed = 702,
    ArmStale = 703,
    WrongContext = 704,
    WrongParties = 705,
    WrongRequestType = 706,
    WrongAsset = 707,
    OverArmed = 708,
    NonPositive = 709,
    BadArgs = 710,
    RepayUsed = 711,
    WrongPull = 712,
    PullPending = 713,
    FeeBeforeRepay = 714,
    WrongFeeRecipient = 715,
    FeeMismatch = 716,
    FeeUsed = 717,
    DeleteWithoutRepay = 718,
    WrongAuctionUser = 719,
    DuplicateDelete = 720,
    WrongRuleType = 721,
}

/// Long enough to outlive the ledger it is about; a new ledger starts a fresh `Use`.
const USE_TTL: u32 = 100;

#[contract]
pub struct ParachutePolicy;

#[contractimpl]
impl ParachutePolicy {
    /// One policy per guard pair: the delegate names its guard, pool and debt asset.
    pub fn __constructor(env: Env, rescue_delegate: Address) {
        let d = RescueDelegateClient::new(&env, &rescue_delegate).config();
        env.storage()
            .instance()
            .set(&Key::Config, &Config { delegate: rescue_delegate, pool: d.pool, debt_asset: d.debt_asset });
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }

    pub fn get_use(env: Env, account: Address) -> Option<Use> {
        env.storage().temporary().get(&Key::Use(account))
    }
}

#[contractimpl]
impl Policy for ParachutePolicy {
    type AccountParams = ();

    fn enforce(e: &Env, context: Context, _authenticated_signers: Vec<Signer>, context_rule: ContextRule, smart_account: Address) {
        // The smart account calls this from its own __check_auth, so it is the invoker.
        smart_account.require_auth();
        if !e.storage().persistent().has(&Key::Installed(smart_account.clone(), context_rule.id)) {
            panic_with_error!(e, PolicyError::NotInstalled);
        }
        if let Err(err) = check(e, &context, &smart_account) {
            panic_with_error!(e, err);
        }
    }

    fn install(e: &Env, _install_params: (), context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let cfg = config(e);
        let ok = context_rule.context_type == ContextRuleType::CallContract(cfg.pool)
            || context_rule.context_type == ContextRuleType::CallContract(cfg.debt_asset);
        if !ok {
            panic_with_error!(e, PolicyError::WrongRuleType);
        }
        e.storage().persistent().set(&Key::Installed(smart_account, context_rule.id), &());
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        e.storage().persistent().remove(&Key::Installed(smart_account, context_rule.id));
    }
}

fn config(e: &Env) -> Config {
    e.storage().instance().get(&Key::Config).unwrap()
}

fn check(e: &Env, context: &Context, account: &Address) -> Result<(), PolicyError> {
    let cfg = config(e);
    let c = match context {
        Context::Contract(c) => c,
        _ => return Err(PolicyError::WrongContext),
    };
    let arm = RescueDelegateClient::new(e, &cfg.delegate).get_arm(account).ok_or(PolicyError::NotArmed)?;
    let now = e.ledger().sequence();
    if arm.ledger != now {
        return Err(PolicyError::ArmStale);
    }
    let key = Key::Use(account.clone());
    let mut u: Use = match e.storage().temporary().get::<_, Use>(&key) {
        Some(u) if u.ledger == now => u,
        _ => Use { ledger: now, repay_used: false, pull_pending: 0, fee_used: false },
    };

    if c.contract == cfg.pool && c.fn_name == Symbol::new(e, "submit") {
        if u.repay_used {
            return Err(PolicyError::RepayUsed);
        }
        let total = check_repay(e, &cfg, c, account, &arm)?;
        u.repay_used = true;
        u.pull_pending = total;
    } else if c.contract == cfg.debt_asset && c.fn_name == Symbol::new(e, "transfer") {
        if c.args.len() != 3 {
            return Err(PolicyError::BadArgs);
        }
        let from: Address = arg(e, c, 0)?;
        let to: Address = arg(e, c, 1)?;
        let amount: i128 = arg(e, c, 2)?;
        if from != *account {
            return Err(PolicyError::WrongParties);
        }
        if to == cfg.pool {
            // the pool pulling the repay inside the approved submit
            if u.pull_pending <= 0 || amount != u.pull_pending {
                return Err(PolicyError::WrongPull);
            }
            u.pull_pending = 0;
        } else {
            if !u.repay_used {
                return Err(PolicyError::FeeBeforeRepay);
            }
            if u.pull_pending != 0 {
                return Err(PolicyError::PullPending);
            }
            if u.fee_used {
                return Err(PolicyError::FeeUsed);
            }
            if to != arm.keeper {
                return Err(PolicyError::WrongFeeRecipient);
            }
            if arm.fee <= 0 || amount != arm.fee {
                return Err(PolicyError::FeeMismatch);
            }
            u.fee_used = true;
        }
    } else {
        return Err(PolicyError::WrongContext);
    }
    e.storage().temporary().set(&key, &u);
    e.storage().temporary().extend_ttl(&key, USE_TTL, USE_TTL);
    Ok(())
}

/// rescue_delegate `check_repay` without the nested transfers (OZ hands each context to the policy on
/// its own; the pull is context 2 above). Returns the repay total.
fn check_repay(e: &Env, cfg: &Config, root: &ContractContext, account: &Address, arm: &Arm) -> Result<i128, PolicyError> {
    if root.args.len() != 4 {
        return Err(PolicyError::BadArgs);
    }
    let from: Address = arg(e, root, 0)?;
    let spender: Address = arg(e, root, 1)?;
    let to: Address = arg(e, root, 2)?;
    let requests: Vec<Request> = arg(e, root, 3)?;
    if from != *account || spender != *account || to != *account {
        return Err(PolicyError::WrongParties);
    }
    if requests.is_empty() {
        return Err(PolicyError::BadArgs);
    }
    let mut total: i128 = 0;
    let mut repays: u32 = 0;
    let mut delete = false;
    for r in requests.iter() {
        match r.request_type {
            REQUEST_REPAY => {
                if r.address != cfg.debt_asset {
                    return Err(PolicyError::WrongAsset);
                }
                if r.amount <= 0 {
                    return Err(PolicyError::NonPositive);
                }
                total = total.checked_add(r.amount).ok_or(PolicyError::BadArgs)?;
                repays += 1;
            }
            REQUEST_DELETE_LIQUIDATION_AUCTION => {
                if delete {
                    return Err(PolicyError::DuplicateDelete);
                }
                if r.address != *account {
                    return Err(PolicyError::WrongAuctionUser);
                }
                if r.amount != 0 {
                    return Err(PolicyError::BadArgs);
                }
                delete = true;
            }
            _ => return Err(PolicyError::WrongRequestType),
        }
    }
    if delete && repays == 0 {
        return Err(PolicyError::DeleteWithoutRepay);
    }
    if total > arm.amount {
        return Err(PolicyError::OverArmed);
    }
    Ok(total)
}

fn arg<T: TryFromVal<Env, Val>>(e: &Env, c: &ContractContext, i: u32) -> Result<T, PolicyError> {
    let v = c.args.get(i).ok_or(PolicyError::BadArgs)?;
    T::try_from_val(e, &v).map_err(|_| PolicyError::BadArgs)
}
