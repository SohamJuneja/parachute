#![no_std]
//! Demo SEP-40 price oracle. TESTNET ONLY.
//!
//! ANYONE CAN SET PRICES. `set_price` has no access control on purpose: the
//! demo lets judges crash the XLM price themselves and watch the protected
//! account get rescued while its unprotected twin heads to liquidation. A
//! permissionless oracle is a total loss of funds on any real network, so this
//! contract must never back a pool that holds value.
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
//! Unlike the spike's in-test mock, the timestamp is the ledger time of the last
//! `set_price`, not of the read: a price goes stale 24 hours after it was set.

use soroban_sdk::{contract, contracterror, contractevent, contractimpl, contracttype, Address, Env, Symbol};

pub const DECIMALS: u32 = 7;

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

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum OracleError {
    NonPositivePrice = 401,
}

/// Emitted on every `set_price`, so the price history is visible on explorers.
#[contractevent]
pub struct PriceSet {
    #[topic]
    pub asset: Address,
    pub price: i128,
    pub timestamp: u64,
}

#[contract]
pub struct DemoOracle;

#[contractimpl]
impl DemoOracle {
    /// Sets `asset`'s price (7 decimals) stamped with the current ledger time.
    /// Callable by anyone; see the crate docs.
    pub fn set_price(env: Env, asset: Address, price: i128) -> Result<(), OracleError> {
        if price <= 0 {
            return Err(OracleError::NonPositivePrice);
        }
        let timestamp = env.ledger().timestamp();
        env.storage().instance().set(&asset, &PriceData { price, timestamp });
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        PriceSet { asset, price, timestamp }.publish(&env);
        Ok(())
    }

    pub fn decimals(_env: Env) -> u32 {
        DECIMALS
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let Asset::Stellar(addr) = asset else { return None };
        env.storage().instance().get(&addr)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger};

    #[test]
    fn anyone_sets_price_stamped_at_set_time() {
        let env = Env::default();
        // No mock_all_auths: set_price needs no authorization at all.
        env.ledger().with_mut(|l| l.timestamp = 1_000);
        let id = env.register(DemoOracle, ());
        let c = DemoOracleClient::new(&env, &id);
        let xlm = Address::generate(&env);
        assert_eq!(c.decimals(), 7);
        assert_eq!(c.lastprice(&Asset::Stellar(xlm.clone())), None);
        c.set_price(&xlm, &0_3000000);
        env.ledger().with_mut(|l| l.timestamp = 5_000);
        // The stamp is the set time, not the read time.
        assert_eq!(c.lastprice(&Asset::Stellar(xlm.clone())), Some(PriceData { price: 0_3000000, timestamp: 1_000 }));
        assert_eq!(c.lastprice(&Asset::Other(Symbol::new(&env, "XLM"))), None);
        assert_eq!(c.try_set_price(&xlm, &0), Err(Ok(OracleError::NonPositivePrice)));
        assert_eq!(c.try_set_price(&xlm, &-1), Err(Ok(OracleError::NonPositivePrice)));
    }
}
