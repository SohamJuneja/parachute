#![no_std]
//! Parachute policy for OpenZeppelin smart accounts (OpenZeppelin Contracts for Stellar v0.8.0,
//! commit ddc327eb).
//!
//! It lets the frozen Parachute guard rescue an OZ smart account, with no change to the guard, the
//! rescue_delegate or the Parachute account. The OZ account gets two context rules with no signers
//! and this policy alone: `CallContract(pool)` and `CallContract(debt_asset)`. OZ lets a rule
//! without signers authorize a call when every policy on it accepts (packages/accounts/src/
//! smart_account/storage.rs:358-364 `get_validated_context_by_id`, 491-505
//! `validate_signers_and_policies`). So a keeper sends an `AuthPayload` with no signers and the
//! two rule ids from `rules(account)`, and this policy decides.
//!
//! It approves exactly what contracts/rescue_delegate approves, keyed on the same arm.
//! `guard.rescue` arms the delegate (`arm(account, amount, fee, keeper)`, which only the guard can
//! call, valid in that ledger) before `pool.submit`; this policy reads that arm through the
//! delegate's public `get_arm(account)`. The contexts it accepts, each at most once per ledger per
//! account:
//!
//! 1. Repay: `pool.submit(account, account, account, requests)`, requests one or more
//!    `Repay(debt_asset, amount > 0)` summing to at most the armed amount, plus at most one
//!    `DeleteLiquidationAuction(account, 0)` and only next to a Repay. Same checks as
//!    rescue_delegate `check_repay` (from == spender == to binds every party to the account).
//! 2. The pool's pull inside that submit: `debt_asset.transfer(account, pool, total)`, the exact
//!    total of step 1.
//! 3. Fee: `debt_asset.transfer(account, keeper, fee)`, the armed keeper and fee, after 1 and 2.
//!
//! The delegate keeps its own `repay_used` and `fee_used`, which only its `__check_auth` sets. An OZ
//! account never runs that, so this policy keeps the same flags in its own storage (`Use`, per
//! account, for the arm's ledger).
//!
//! The owner of the OZ account controls the rest through the account's own rules (its signers):
//! `set_paused` stops every rescue until it is called again, and removing either rule from the
//! account uninstalls the policy from it. Keepers read `paused(account)` and `rules(account)`.

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    Address, Env, Executable, Symbol, TryFromVal, Val, Vec,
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

/// Request types: Blend v2.0.0 pool/src/pool/actions.rs:23-34.
pub const REQUEST_REPAY: u32 = 5;
pub const REQUEST_DELETE_LIQUIDATION_AUCTION: u32 = 9;

/// rescue_delegate `Arm` (contracts/rescue_delegate/src/lib.rs), same fields, so the same ScVal map.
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

/// The context rule ids a keeper names in its `AuthPayload`: `[pool, debt]` for the repay entry
/// (`pool.submit` and the pool's pull), `[debt]` for the fee entry.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuleIds {
    pub pool: u32,
    pub debt: u32,
}

/// One OZ account: the rules this policy is installed on, and the owner's pause.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountState {
    pub pool_rule: Option<u32>,
    pub debt_rule: Option<u32>,
    pub paused: bool,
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
    Account(Address),
    Use(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PolicyError {
    /// The account has not installed this policy on both rules (or on the rule in use).
    NotInstalled = 701,
    /// The delegate holds no arm for the account: no rescue is running.
    NotArmed = 702,
    /// The arm is from an earlier ledger.
    ArmStale = 703,
    /// A call other than `pool.submit` or `debt_asset.transfer`, or not a contract call.
    WrongContext = 704,
    WrongParties = 705,
    WrongRequestType = 706,
    WrongAsset = 707,
    /// The repay requests add up to more than the armed amount.
    OverArmed = 708,
    NonPositive = 709,
    BadArgs = 710,
    /// A second repay in the arm's ledger.
    RepayUsed = 711,
    /// A transfer to the pool that is not the pull of the approved repay.
    WrongPull = 712,
    /// A fee before the pool pulled the repay.
    PullPending = 713,
    FeeBeforeRepay = 714,
    WrongFeeRecipient = 715,
    FeeMismatch = 716,
    /// A second fee in the arm's ledger.
    FeeUsed = 717,
    DeleteWithoutRepay = 718,
    WrongAuctionUser = 719,
    DuplicateDelete = 720,
    /// `install` on a rule that is not `CallContract(pool)` or `CallContract(debt_asset)`.
    WrongRuleType = 721,
    /// The owner paused rescues (`set_paused`).
    Paused = 722,
    /// `install` on a second rule for the same contract.
    AlreadyInstalled = 723,
    /// `enforce` from a rule that is not the one installed for the context's contract.
    WrongRule = 724,
}

/// The network's maximum entry TTL on testnet, as contracts/guard `MAX_ENTRY_TTL` (3,110,400
/// ledgers, `StateArchivalSettings.maxEntryTtl`). An entry may live until `sequence + max - 1`.
pub const MAX_ENTRY_TTL: u32 = 3_110_400;
pub const TTL_EXTEND_TO: u32 = MAX_ENTRY_TTL - 1;
const LEDGERS_PER_DAY: u32 = 17_280;
/// Extend only a week below the max, as the guard does, so most calls write no rent.
pub const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - 7 * LEDGERS_PER_DAY;
/// `Use` only matters in the ledger it is about; a new ledger starts a fresh one.
const USE_TTL: u32 = 100;

#[contractevent(topics = ["oz_installed"])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstalledEvent {
    #[topic]
    pub account: Address,
    pub rule_id: u32,
    pub contract: Address,
}

#[contractevent(topics = ["oz_uninstalled"])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UninstalledEvent {
    #[topic]
    pub account: Address,
    pub rule_id: u32,
}

#[contractevent(topics = ["oz_paused"])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PausedEvent {
    #[topic]
    pub account: Address,
    pub paused: bool,
}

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
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }

    /// The rule ids a keeper puts in its `AuthPayload`. `NotInstalled` until both rules have the policy.
    pub fn rules(env: Env, account: Address) -> Result<RuleIds, PolicyError> {
        match state(&env, &account) {
            Some(AccountState { pool_rule: Some(pool), debt_rule: Some(debt), .. }) => Ok(RuleIds { pool, debt }),
            _ => Err(PolicyError::NotInstalled),
        }
    }

    /// True while the owner has paused rescues; keepers skip the account.
    pub fn paused(env: Env, account: Address) -> bool {
        state(&env, &account).is_some_and(|s| s.paused)
    }

    pub fn account_state(env: Env, account: Address) -> Option<AccountState> {
        state(&env, &account)
    }

    /// The owner pauses or resumes rescues. Needs the account's own authorization, which the
    /// Parachute rules cannot give (they only cover the pool and the debt asset). The pause
    /// outlives the rules: removing and adding them again keeps it.
    pub fn set_paused(env: Env, account: Address, paused: bool) -> Result<(), PolicyError> {
        account.require_auth();
        let mut s = state(&env, &account).ok_or(PolicyError::NotInstalled)?;
        s.paused = paused;
        if !paused && s.pool_rule.is_none() && s.debt_rule.is_none() {
            // resumed with no rules left (see uninstall): nothing to keep
            env.storage().persistent().remove(&Key::Account(account.clone()));
        } else {
            save(&env, &account, &s);
        }
        PausedEvent { account, paused }.publish(&env);
        Ok(())
    }

    pub fn get_use(env: Env, account: Address) -> Option<Use> {
        env.storage().temporary().get(&Key::Use(account))
    }

    /// Anyone may call it: extends this policy's instance and code, the account's entry here, and
    /// the account's contract instance and code, each to `TTL_EXTEND_TO` once below `TTL_THRESHOLD`.
    /// The OZ account extends its own rule entries when it reads them (30 days; storage.rs:1603-1614
    /// `get_persistent_entry`); a keeper's TTL pass covers them for longer gaps.
    pub fn keep_alive(env: Env, account: Address) {
        keep_alive(&env, &account);
    }
}

#[contractimpl]
impl Policy for ParachutePolicy {
    type AccountParams = ();

    fn enforce(e: &Env, context: Context, _authenticated_signers: Vec<Signer>, context_rule: ContextRule, smart_account: Address) {
        // The smart account calls this from its own __check_auth, so it is the invoker.
        smart_account.require_auth();
        if let Err(err) = enforce(e, &context, &context_rule, &smart_account) {
            panic_with_error!(e, err);
        }
        keep_alive(e, &smart_account);
    }

    fn install(e: &Env, _install_params: (), context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let cfg = config(e);
        let mut s = state(e, &smart_account).unwrap_or(AccountState { pool_rule: None, debt_rule: None, paused: false });
        let (slot, contract) = match context_rule.context_type {
            ContextRuleType::CallContract(ref c) if *c == cfg.pool => (&mut s.pool_rule, c.clone()),
            ContextRuleType::CallContract(ref c) if *c == cfg.debt_asset => (&mut s.debt_rule, c.clone()),
            _ => panic_with_error!(e, PolicyError::WrongRuleType),
        };
        if slot.is_some_and(|id| id != context_rule.id) {
            panic_with_error!(e, PolicyError::AlreadyInstalled);
        }
        *slot = Some(context_rule.id);
        save(e, &smart_account, &s);
        // A newly protected account's instance and code get the full TTL here, not the network
        // minimum it was deployed with (review finding 2).
        keep_alive(e, &smart_account);
        InstalledEvent { account: smart_account, rule_id: context_rule.id, contract }.publish(e);
    }

    /// OZ calls this through `try_uninstall` when the rule or the policy is removed
    /// (storage.rs:1019-1050, 1356-1380), so it never fails. A paused account keeps its entry with
    /// no rules, so removing and adding the rules again does not lift the owner's pause (review
    /// finding 3); only `set_paused(account, false)` does.
    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let Some(mut s) = state(e, &smart_account) else { return };
        if s.pool_rule == Some(context_rule.id) {
            s.pool_rule = None;
        }
        if s.debt_rule == Some(context_rule.id) {
            s.debt_rule = None;
        }
        if s.pool_rule.is_none() && s.debt_rule.is_none() && !s.paused {
            e.storage().persistent().remove(&Key::Account(smart_account.clone()));
        } else {
            save(e, &smart_account, &s);
        }
        UninstalledEvent { account: smart_account, rule_id: context_rule.id }.publish(e);
    }
}

fn config(e: &Env) -> Config {
    e.storage().instance().get(&Key::Config).unwrap()
}

fn state(e: &Env, account: &Address) -> Option<AccountState> {
    e.storage().persistent().get(&Key::Account(account.clone()))
}

fn save(e: &Env, account: &Address, s: &AccountState) {
    let key = Key::Account(account.clone());
    e.storage().persistent().set(&key, s);
    e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn keep_alive(e: &Env, account: &Address) {
    e.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    let key = Key::Account(account.clone());
    if e.storage().persistent().has(&key) {
        e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    if let Some(Executable::Wasm(_)) = account.executable() {
        e.deployer().extend_ttl_for_contract_instance(account.clone(), TTL_THRESHOLD, TTL_EXTEND_TO);
        e.deployer().extend_ttl_for_code(account.clone(), TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

fn enforce(e: &Env, context: &Context, rule: &ContextRule, account: &Address) -> Result<(), PolicyError> {
    let cfg = config(e);
    let s = state(e, account).ok_or(PolicyError::NotInstalled)?;
    if s.paused {
        return Err(PolicyError::Paused);
    }
    let c = match context {
        Context::Contract(c) => c,
        _ => return Err(PolicyError::WrongContext),
    };
    let installed = if c.contract == cfg.pool {
        s.pool_rule
    } else if c.contract == cfg.debt_asset {
        s.debt_rule
    } else {
        return Err(PolicyError::WrongContext);
    };
    match installed {
        None => return Err(PolicyError::NotInstalled),
        Some(id) if id != rule.id => return Err(PolicyError::WrongRule),
        Some(_) => {}
    }
    check(e, &cfg, c, account)
}

fn check(e: &Env, cfg: &Config, c: &ContractContext, account: &Address) -> Result<(), PolicyError> {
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
        let total = check_repay(e, cfg, c, account, &arm)?;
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

/// rescue_delegate `check_repay` without the nested transfers (OZ hands each context to the policy
/// on its own; the pull is context 2 above). Returns the repay total.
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
