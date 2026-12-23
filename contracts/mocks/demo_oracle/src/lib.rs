#![no_std]
//! Demo SEP-40 price oracle. TESTNET ONLY.
//!
//! ANYONE CAN SET PRICES while no lock is active. `set_price` has no access
//! control on purpose: the demo lets judges crash the XLM price themselves and
//! watch the protected account get rescued while its unprotected twin heads to
//! liquidation. A permissionless oracle is a total loss of funds on any real
//! network, so this contract must never back a pool that holds value.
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
//! `upgrade(new_wasm_hash)` (admin only) swaps the code in place, so the pool,
//! which fixes its oracle address at creation, keeps working across changes.

use soroban_sdk::{contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN, Env, Symbol};

pub const DECIMALS: u32 = 7;
pub const MAX_LOCK_TTL: u32 = 60;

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
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Admin,
    Lock,
    Price(Address),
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

#[contract]
pub struct DemoOracle;

fn active_lock(env: &Env) -> Option<Lock> {
    let lock: Lock = env.storage().instance().get(&Key::Lock)?;
    (env.ledger().sequence() < lock.expires_ledger).then_some(lock)
}

fn bump(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn store_lock(env: &Env, holder: Address, ttl: u32) -> Lock {
    let lock = Lock { holder: holder.clone(), ttl, expires_ledger: env.ledger().sequence() + ttl };
    env.storage().instance().set(&Key::Lock, &lock);
    bump(env);
    Locked { holder, expires_ledger: lock.expires_ledger }.publish(env);
    lock
}

#[contractimpl]
impl DemoOracle {
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&Key::Admin, &admin);
        bump(&env);
    }

    /// Sets `asset`'s price (7 decimals) stamped with the current ledger time.
    /// Public while no lock is active; while one is, only its holder (with auth).
    pub fn set_price(env: Env, caller: Address, asset: Address, price: i128) -> Result<(), OracleError> {
        if let Some(lock) = active_lock(&env) {
            if caller != lock.holder {
                return Err(OracleError::LockHeld);
            }
            caller.require_auth();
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

    /// Takes the lock for `ttl_ledgers` (1..=60) if it is free, expired, or already `holder`'s.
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
        Ok(store_lock(&env, holder, ttl_ledgers))
    }

    /// Extends `holder`'s active lock by its ttl, counted from the current ledger.
    pub fn renew(env: Env, holder: Address) -> Result<Lock, OracleError> {
        holder.require_auth();
        match active_lock(&env) {
            Some(lock) if lock.holder == holder => Ok(store_lock(&env, holder, lock.ttl)),
            _ => Err(OracleError::NotHolder),
        }
    }

    /// Frees the lock. A no-op when it is already free or expired; refused while
    /// someone else holds it.
    pub fn release(env: Env, holder: Address) -> Result<(), OracleError> {
        holder.require_auth();
        match active_lock(&env) {
            Some(lock) if lock.holder != holder => Err(OracleError::NotHolder),
            Some(_) => {
                env.storage().instance().remove(&Key::Lock);
                Released { holder }.publish(&env);
                Ok(())
            }
            None => {
                env.storage().instance().remove(&Key::Lock);
                Ok(())
            }
        }
    }

    /// The active lock, or None when it is free or expired.
    pub fn lock_status(env: Env) -> Option<Lock> {
        active_lock(&env)
    }

    /// Replaces this contract's code. Admin only.
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        let admin: Address = env.storage().instance().get(&Key::Admin).expect("admin set in the constructor");
        admin.require_auth();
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
