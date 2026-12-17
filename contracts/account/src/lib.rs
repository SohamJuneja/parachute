#![no_std]
//! Parachute account (spike): minimal custom account.
//!
//! - Normal use: the owner's ed25519 signature over the auth payload.
//! - Rescue: if delegates are attached to the auth entry, each must be the
//!   registered rescue delegate (unknown ones are rejected before anything is
//!   forwarded), then auth is delegated to it with `delegate_auth`.
//! - An account deployed with no rescue delegate (the testnet "twin") refuses
//!   every delegated entry with UnknownDelegate, so only its owner can act.
//!
//! Pattern from stellar/soroban-examples modular_account/src/lib.rs:47-81.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    Address, BytesN, Env, Vec,
};

#[contracttype]
enum Key {
    Owner,
    RescueDelegate,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AccountError {
    MissingSignature = 101,
    UnknownDelegate = 102,
}

#[contract]
pub struct Account;

#[contractimpl]
impl Account {
    pub fn __constructor(env: Env, owner: BytesN<32>, rescue_delegate: Option<Address>) {
        env.storage().instance().set(&Key::Owner, &owner);
        if let Some(d) = rescue_delegate {
            env.storage().instance().set(&Key::RescueDelegate, &d);
        }
    }

    pub fn owner(env: Env) -> BytesN<32> {
        env.storage().instance().get(&Key::Owner).unwrap()
    }

    pub fn rescue_delegate(env: Env) -> Option<Address> {
        env.storage().instance().get(&Key::RescueDelegate)
    }
}

#[contractimpl]
impl CustomAccountInterface for Account {
    /// Owner ed25519 signature, or Void when authenticating through a delegate.
    type Signature = Option<BytesN<64>>;
    type Error = AccountError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: Option<BytesN<64>>,
        _auth_contexts: Vec<Context>,
    ) -> Result<(), AccountError> {
        let delegates = env.custom_account().get_delegated_signers();
        if !delegates.is_empty() {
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

        let sig = signature.ok_or(AccountError::MissingSignature)?;
        let owner: BytesN<32> = env.storage().instance().get(&Key::Owner).unwrap();
        // Panics (auth failure) on a bad signature.
        env.crypto().ed25519_verify(&owner, &signature_payload.into(), &sig);
        Ok(())
    }
}
