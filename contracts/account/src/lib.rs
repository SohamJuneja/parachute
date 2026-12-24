#![no_std]
//! Parachute account: a minimal custom account owned by an `Address`.
//!
//! - Normal use: the owner authorizes `account.__check_auth(payload)` through
//!   `owner.require_auth_for_args((payload,))`. The owner is usually a G
//!   address (a wallet key), so its authorization is an ordinary G-address
//!   entry: source-account credentials when the owner is the transaction's
//!   source, or an entry the wallet signs with `signAuthEntry`. The host lets
//!   `__check_auth` call `require_auth` on another address (soroban-env-host
//!   30.0.1 src/auth.rs:127-128, 1290-1298).
//!   Why not the owner's ed25519 key over the payload: the account's own entry
//!   is address-bound (CAP-71 `sorobanCredentialsAddressV2`, which testnet
//!   simulation returns), and Varial refuses to sign a with-address preimage
//!   whose address is not the wallet's own account (stellar/freighter
//!   extension/src/popup/views/SignAuthEntry/index.tsx, "a smart-wallet/contract
//!   authorizer ... is blocked"). Binding the owner's authorization to this
//!   account's payload keeps the address binding and works with any wallet.
//! - Rescue: if delegates are attached to the auth entry, each must be the
//!   registered rescue delegate (unknown ones are rejected before anything is
//!   forwarded), then auth is delegated to it with `delegate_auth`.
//! - Pause: the owner can pause rescues (`set_paused`). While paused every
//!   delegated entry is refused with `Paused`; the owner path still works.
//! - An account deployed with no rescue delegate (the testnet "twin") refuses
//!   every delegated entry with `UnknownDelegate`, so only its owner can act.
//!
//! - TTL: `__check_auth` (owner and rescue paths alike) and `set_paused`
//!   extend this account's instance and code to `TTL_EXTEND_TO` once the TTL
//!   is below `TTL_THRESHOLD` (soroban-sdk 30.0.0 storage.rs:615-638).
//!
//! Delegation pattern from stellar/soroban-examples modular_account/src/lib.rs:47-81.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    vec, Address, BytesN, Env, IntoVal, Vec,
};

/// The network's maximum entry TTL, `StateArchivalSettings.maxEntryTtl`
/// (`CONFIG_SETTING_STATE_ARCHIVAL`): 3,110,400 ledgers on testnet, read with
/// getLedgerEntries at ledger 6,423,093 (protocol 30). The largest `extend_to`
/// is one below it (soroban-env-host 30.0.1 ledger_info.rs:25-30). Same values
/// as the guard (contracts/guard/src/lib.rs).
pub const MAX_ENTRY_TTL: u32 = 3_110_400;
pub const TTL_EXTEND_TO: u32 = MAX_ENTRY_TTL - 1;
/// Extend once the TTL is a week (7 x 17,280 ledgers) below the max.
pub const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - 7 * 17_280;

fn keep_alive(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[contracttype]
enum Key {
    Owner,
    RescueDelegate,
    Paused,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AccountError {
    UnknownDelegate = 102,
    Paused = 103,
}

/// Emitted when the owner pauses or resumes rescues.
#[contractevent(topics = ["parachute", "paused"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PausedChanged {
    pub paused: bool,
}

#[contract]
pub struct Account;

#[contractimpl]
impl Account {
    pub fn __constructor(env: Env, owner: Address, rescue_delegate: Option<Address>) {
        env.storage().instance().set(&Key::Owner, &owner);
        if let Some(d) = rescue_delegate {
            env.storage().instance().set(&Key::RescueDelegate, &d);
        }
        keep_alive(&env);
    }

    pub fn owner(env: Env) -> Address {
        env.storage().instance().get(&Key::Owner).unwrap()
    }

    pub fn rescue_delegate(env: Env) -> Option<Address> {
        env.storage().instance().get(&Key::RescueDelegate)
    }

    pub fn paused(env: Env) -> bool {
        env.storage().instance().get(&Key::Paused).unwrap_or(false)
    }

    /// Owner only (through this account's own auth): pause or resume rescues.
    /// A delegate can never authorize this, because the rescue delegate only
    /// approves `pool.submit` and the fee transfer (rescue_delegate/src/lib.rs).
    pub fn set_paused(env: Env, paused: bool) -> Result<(), AccountError> {
        env.current_contract_address().require_auth();
        env.storage().instance().set(&Key::Paused, &paused);
        keep_alive(&env);
        PausedChanged { paused }.publish(&env);
        Ok(())
    }
}

#[contractimpl]
impl CustomAccountInterface for Account {
    /// Always Void: the owner authorizes through its own entry, the rescue
    /// path through the attached delegate.
    type Signature = ();
    type Error = AccountError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        _signature: (),
        _auth_contexts: Vec<Context>,
    ) -> Result<(), AccountError> {
        keep_alive(&env);
        let delegates = env.custom_account().get_delegated_signers();
        if !delegates.is_empty() {
            if env.storage().instance().get(&Key::Paused).unwrap_or(false) {
                return Err(AccountError::Paused);
            }
            let registered: Option<Address> = env.storage().instance().get(&Key::RescueDelegate);
            // Validate every delegate before forwarding to any of them.
            for d in delegates.iter() {
                if Some(&d) != registered.as_ref() {
                    return Err(AccountError::UnknownDelegate);
                }
            }
            for d in delegates.iter() {
                env.custom_account().delegate_auth(&d);
            }
            return Ok(());
        }

        let owner: Address = env.storage().instance().get(&Key::Owner).unwrap();
        let payload: BytesN<32> = signature_payload.to_bytes();
        // Fails the whole authorization unless the owner authorized
        // `<this account>.__check_auth(payload)` for this exact payload.
        owner.require_auth_for_args(vec![&env, payload.into_val(&env)]);
        Ok(())
    }
}

#[cfg(test)]
mod test;
