#![no_std]
//! Stand-in for the Comet BLND:USDC 80/20 LP token behind the Blend backstop.
//! TESTNET ONLY.
//!
//! ANYONE CAN CALL `set_pool` AND `mint`. It exists only so a demo pool can meet
//! the backstop threshold without a real Comet pool; it must never sit behind a
//! pool that holds value.
//!
//! The backstop calls, on the backstop token (Blend v2.0.0):
//! - get_total_supply, get_balance(blnd), get_balance(usdc) in load_pool_backstop_data
//!   (backstop/src/backstop/pool.rs:37-40), reached from the pool's set_status
//! - transfer(from, backstop, amount) in execute_deposit (backstop/src/backstop/deposit.rs:19-20)

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env};

/// About 30 days at 5-second ledgers.
const TTL_THRESHOLD: u32 = 17_280 * 29;
const TTL_EXTEND_TO: u32 = 17_280 * 30;

#[contracttype]
enum Key {
    Supply,
    Underlying(Address),
    Balance(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum CometError {
    BadAmount = 501,
    InsufficientBalance = 502,
}

#[contract]
pub struct MockComet;

#[contractimpl]
impl MockComet {
    /// Sets the LP total supply and the underlying BLND and USDC the LP holds.
    pub fn set_pool(env: Env, supply: i128, blnd: Address, blnd_amt: i128, usdc: Address, usdc_amt: i128) {
        let s = env.storage().instance();
        s.set(&Key::Supply, &supply);
        s.set(&Key::Underlying(blnd), &blnd_amt);
        s.set(&Key::Underlying(usdc), &usdc_amt);
        s.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Credits LP tokens. Permissionless; see the crate docs.
    pub fn mint(env: Env, to: Address, amount: i128) -> Result<(), CometError> {
        if amount < 0 {
            return Err(CometError::BadAmount);
        }
        let bal = Self::balance(env.clone(), to.clone());
        env.storage().instance().set(&Key::Balance(to), &(bal + amount));
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(())
    }

    pub fn get_total_supply(env: Env) -> i128 {
        env.storage().instance().get(&Key::Supply).unwrap_or(0)
    }

    pub fn get_balance(env: Env, token: Address) -> i128 {
        env.storage().instance().get(&Key::Underlying(token)).unwrap_or(0)
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage().instance().get(&Key::Balance(id)).unwrap_or(0)
    }

    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) -> Result<(), CometError> {
        from.require_auth();
        if amount < 0 {
            return Err(CometError::BadAmount);
        }
        let fb = Self::balance(env.clone(), from.clone());
        if fb < amount {
            return Err(CometError::InsufficientBalance);
        }
        env.storage().instance().set(&Key::Balance(from), &(fb - amount));
        let tb = Self::balance(env.clone(), to.clone());
        env.storage().instance().set(&Key::Balance(to), &(tb + amount));
        Ok(())
    }
}
