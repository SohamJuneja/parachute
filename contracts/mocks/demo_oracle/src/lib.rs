#![no_std]
//! Demo SEP-40 price oracle. TESTNET ONLY.
//!
//! ANYONE CAN SET PRICES while no lock is active, for the listed assets only.
//! `set_price` has no access control on purpose: the demo lets judges crash the XLM price themselves and
//! watch the protected account get rescued while its unprotected twin heads to
//! liquidation. A permissionless oracle is a total loss of funds on any real
//! network, so this contract must never back a pool that holds value.
//!
//! Asset list: `set_price` accepts only the assets the admin listed with
//! `set_assets(assets)` (on testnet the pool's two reserves, XLM and PUSD,
//! which are also the only assets the demo prices) and refuses any other with
//! `UnknownAsset`. With no list stored it refuses every asset, so a fresh
//! deploy or an upgrade prices nothing until the admin calls `set_assets`.
//! `assets()` returns the list.
//!
//! Concurrent demos share this oracle, so a run can take a short lock:
//! - `lock(holder, ttl_ledgers)` needs the holder's auth and succeeds when the
//!   lock is free, expired, or already the holder's. `ttl_ledgers` is 1..=60.
//! - `renew(holder)` extends an active lock by its ttl, `release(holder)` frees it.
//! - `lock_status()` returns the active lock (holder and expiry ledger), or None.
//! - While a lock is active, `set_price` needs `caller == holder` and the
//!   caller's auth. An expired lock is treated as free.
//!
//! A lock is active while the current ledger sequence is below `expires_ledger`.
//!
//! Hold cap: one holder may keep the lock for at most `MAX_HOLD_LEDGERS` (120)
//! in total, renewals included, counted from `since`, the ledger its hold
//! began. A `lock` by the same holder while its lock is active, or within
//! `COOLDOWN_LEDGERS` (12) after it ended or was released, continues the same
//! hold. Every expiry is capped at `since + MAX_HOLD_LEDGERS`; at that ledger
//! the lock frees, and the same holder gets `HoldExhausted` until
//! `COOLDOWN_LEDGERS` more ledgers have passed, so the oracle is free for
//! others for at least 12 ledgers. (A different key is a different holder: the
//! cap stops a single run from keeping the shared oracle, not a determined
//! attacker with many keys, which the open `set_price` makes moot anyway.)
//!
//! The pool reads exactly two functions (Blend v2.0.0):
//! - `decimals()`, in pool/src/pool/pool.rs:106-107 (load_price_decimals)
//! - `lastprice(Asset::Stellar(asset))`, in pool/src/pool/pool.rs:123-125 (load_price),
//!   which rejects a price that is <= 0 or older than 24 hours (pool.rs:126-128).
//!
//! `Asset` and `PriceData` have the same shape as the spec types exported by the
//! vendored pool wasm (`stellar contract info interface --wasm pool_v2.0.0.wasm`),
//! so they encode to identical XDR.
//!
//! The timestamp is the ledger time of the last `set_price`, not of the read: a
//! price goes stale 24 hours after it was set.
//!
//! `force_release()` (admin only) frees a stuck or abused lock at once. It
//! ends the holder's hold as if its cap had been reached: the oracle is free
//! now, and that holder gets `HoldExhausted` until `COOLDOWN_LEDGERS` have
//! passed, so the same key cannot take it straight back. The cooldown is
//! stored as its end ledger under `Key::Cooldown(holder)`, not derived from
//! `since`, so it holds at any ledger sequence (an earlier version set
//! `since = seq - MAX_HOLD_LEDGERS`, which saturated to 0 below ledger 120
//! and let the holder straight back in). A no-op when no lock is active.
//!
//! `upgrade(new_wasm_hash)` (admin only) swaps the code in place, so the pool,
//! which fixes its oracle address at creation, keeps working across changes.

use soroban_sdk::{contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN, Env, Symbol, Vec};

pub const DECIMALS: u32 = 7;
pub const MAX_LOCK_TTL: u32 = 60;
/// Most ledgers one holder may keep the lock, renewals included.
pub const MAX_HOLD_LEDGERS: u32 = 120;
/// Ledgers after a hold ends before the same holder may start a new one.
pub const COOLDOWN_LEDGERS: u32 = 12;

/// About 30 days at 5-second ledgers.
const TTL_THRESHOLD: u32 = 17_280 * 29;
const TTL_EXTEND_TO: u32 = 17_280 * 30;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Lock {
    pub holder: Address,
    pub ttl: u32,
    /// The first ledger at which the lock no longer applies.
    pub expires_ledger: u32,
    /// The ledger this holder's hold began; expiry never passes `since + MAX_HOLD_LEDGERS`.
    pub since: u32,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Admin,
    Price(Address),
    /// The current or last lock, kept after expiry or release for the cooldown.
    /// (Before the hold cap the lock lived under `Lock`, without `since`; an
    /// in-place upgrade leaves that record behind, unread.)
    Hold,
    /// The assets `set_price` accepts (`set_assets`, admin only).
    Assets,
    /// The first ledger at which a holder freed by `force_release` may lock again.
    Cooldown(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum OracleError {
    NonPositivePrice = 401,
    /// An active lock belongs to someone else.
    LockHeld = 402,
    /// renew or release by an address that does not hold the active lock.
    NotHolder = 403,
    /// ttl_ledgers is 0 or above MAX_LOCK_TTL.
    BadTtl = 404,
    /// The holder used its MAX_HOLD_LEDGERS; it may lock again COOLDOWN_LEDGERS after the hold ended.
    HoldExhausted = 405,
    /// set_price for an asset that is not in the admin's list (`set_assets`).
    UnknownAsset = 406,
}

/// Emitted on every `set_price`, so the price history is visible on explorers.
#[contractevent]
pub struct PriceSet {
    #[topic]
    pub asset: Address,
    pub price: i128,
    pub timestamp: u64,
}

/// Emitted by `lock` and `renew`.
#[contractevent]
pub struct Locked {
    #[topic]
    pub holder: Address,
    pub expires_ledger: u32,
}

/// Emitted by `release` when it frees a lock.
#[contractevent]
pub struct Released {
    #[topic]
    pub holder: Address,
}

/// Emitted by `force_release` when the admin frees someone's active lock.
#[contractevent]
pub struct ForceReleased {
    #[topic]
    pub holder: Address,
    pub ledger: u32,
}

/// Emitted by `set_assets`.
#[contractevent]
pub struct AssetsSet {
    pub assets: Vec<Address>,
}

#[contract]
pub struct DemoOracle;

fn admin(env: &Env) -> Address {
    env.storage().instance().get(&Key::Admin).expect("admin set in the constructor")
}

fn listed(env: &Env, asset: &Address) -> bool {
    env.storage().instance().get::<_, Vec<Address>>(&Key::Assets).is_some_and(|l| l.contains(asset))
}

fn last_lock(env: &Env) -> Option<Lock> {
    env.storage().instance().get(&Key::Hold)
}

fn active_lock(env: &Env) -> Option<Lock> {
    let lock = last_lock(env)?;
    (env.ledger().sequence() < lock.expires_ledger).then_some(lock)
}

fn bump(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn store_lock(env: &Env, holder: Address, ttl: u32, since: u32) -> Result<Lock, OracleError> {
    let seq = env.ledger().sequence();
    let cap = since.saturating_add(MAX_HOLD_LEDGERS);
    if seq >= cap {
        return Err(OracleError::HoldExhausted);
    }
    let lock = Lock { holder: holder.clone(), ttl, expires_ledger: seq.saturating_add(ttl).min(cap), since };
    env.storage().instance().set(&Key::Hold, &lock);
    bump(env);
    Locked { holder, expires_ledger: lock.expires_ledger }.publish(env);
    Ok(lock)
}

#[contractimpl]
impl DemoOracle {
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&Key::Admin, &admin);
        bump(&env);
    }

    /// Admin only: the assets `set_price` accepts, replacing any earlier list.
    pub fn set_assets(env: Env, assets: Vec<Address>) {
        admin(&env).require_auth();
        env.storage().instance().set(&Key::Assets, &assets);
        bump(&env);
        AssetsSet { assets }.publish(&env);
    }

    /// The assets `set_price` accepts (empty when the admin set none).
    pub fn assets(env: Env) -> Vec<Address> {
        env.storage().instance().get(&Key::Assets).unwrap_or_else(|| Vec::new(&env))
    }

    /// Sets `asset`'s price (7 decimals) stamped with the current ledger time.
    /// Public while no lock is active; while one is, only its holder (with auth).
    /// Only for an asset in the admin's list (`UnknownAsset` otherwise).
    pub fn set_price(env: Env, caller: Address, asset: Address, price: i128) -> Result<(), OracleError> {
        if let Some(lock) = active_lock(&env) {
            if caller != lock.holder {
                return Err(OracleError::LockHeld);
            }
            caller.require_auth();
        }
        if !listed(&env, &asset) {
            return Err(OracleError::UnknownAsset);
        }
        if price <= 0 {
            return Err(OracleError::NonPositivePrice);
        }
        let timestamp = env.ledger().timestamp();
        env.storage().instance().set(&Key::Price(asset.clone()), &PriceData { price, timestamp });
        bump(&env);
        PriceSet { asset, price, timestamp }.publish(&env);
        Ok(())
    }

    /// Takes the lock for `ttl_ledgers` (1..=60) if it is free, expired, or
    /// already `holder`'s, within the hold cap (module doc).
    pub fn lock(env: Env, holder: Address, ttl_ledgers: u32) -> Result<Lock, OracleError> {
        holder.require_auth();
        if ttl_ledgers == 0 || ttl_ledgers > MAX_LOCK_TTL {
            return Err(OracleError::BadTtl);
        }
        if let Some(lock) = active_lock(&env) {
            if lock.holder != holder {
                return Err(OracleError::LockHeld);
            }
        }
        let seq = env.ledger().sequence();
        let cooldown = Key::Cooldown(holder.clone());
        if let Some(until) = env.storage().instance().get::<_, u32>(&cooldown) {
            if seq < until {
                return Err(OracleError::HoldExhausted);
            }
            env.storage().instance().remove(&cooldown);
        }
        let since = match last_lock(&env) {
            // Active, or ended less than COOLDOWN_LEDGERS ago: the same hold.
            Some(l) if l.holder == holder && seq < l.expires_ledger.saturating_add(COOLDOWN_LEDGERS) => l.since,
            _ => seq,
        };
        store_lock(&env, holder, ttl_ledgers, since)
    }

    /// Extends `holder`'s active lock by its ttl, counted from the current
    /// ledger, never past `since + MAX_HOLD_LEDGERS`.
    pub fn renew(env: Env, holder: Address) -> Result<Lock, OracleError> {
        holder.require_auth();
        match active_lock(&env) {
            Some(lock) if lock.holder == holder => store_lock(&env, holder, lock.ttl, lock.since),
            _ => Err(OracleError::NotHolder),
        }
    }

    /// Frees the lock. A no-op when it is already free or expired; refused while
    /// someone else holds it.
    pub fn release(env: Env, holder: Address) -> Result<(), OracleError> {
        holder.require_auth();
        match active_lock(&env) {
            Some(lock) if lock.holder != holder => Err(OracleError::NotHolder),
            Some(mut lock) => {
                // Kept, ended now, so a re-lock within the cooldown continues this hold.
                lock.expires_ledger = env.ledger().sequence();
                env.storage().instance().set(&Key::Hold, &lock);
                Released { holder }.publish(&env);
                Ok(())
            }
            None => Ok(()),
        }
    }

    /// Admin only: frees the active lock at once and puts its holder in the
    /// cooldown (module doc). Returns the holder it freed, or None when no
    /// lock was active.
    pub fn force_release(env: Env) -> Result<Option<Address>, OracleError> {
        admin(&env).require_auth();
        let Some(mut lock) = active_lock(&env) else { return Ok(None) };
        let seq = env.ledger().sequence();
        lock.expires_ledger = seq;
        env.storage().instance().set(&Key::Hold, &lock);
        // The hold counts as used up: lock() by this holder is refused until
        // the cooldown ends, at any ledger sequence (no subtraction from seq).
        env.storage().instance().set(&Key::Cooldown(lock.holder.clone()), &seq.saturating_add(COOLDOWN_LEDGERS));
        bump(&env);
        ForceReleased { holder: lock.holder.clone(), ledger: seq }.publish(&env);
        Ok(Some(lock.holder))
    }

    /// The active lock, or None when it is free or expired.
    pub fn lock_status(env: Env) -> Option<Lock> {
        active_lock(&env)
    }

    /// Replaces this contract's code. Admin only.
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        admin(&env).require_auth();
        // Kept as deployed on testnet: switching to `update_current_contract`
        // would change this wasm's hash.
        #[allow(deprecated)]
        env.deployer().update_current_contract_wasm(new_wasm_hash);
    }

    pub fn decimals(_env: Env) -> u32 {
        DECIMALS
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let Asset::Stellar(addr) = asset else { return None };
        env.storage().instance().get(&Key::Price(addr))
    }
}

#[cfg(test)]
mod test;
