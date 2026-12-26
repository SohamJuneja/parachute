//! Owner path and pause, under enforcing auth with explicit entries.
//!
//! The owner here is `KeyOwner`, a one-key custom account, standing in for the
//! wallet's G address: the account under test only calls
//! `owner.require_auth_for_args((payload,))`, so any owner `Address` takes the
//! same path through the host. The G-address case runs on testnet
//! (web/e2e/protect.mjs drives it with a test key).
//!
//! Entries use `AddressV2` credentials and the address-bound preimage
//! (HashIdPreimage::SorobanAuthorizationWithAddress), which is what testnet
//! simulation returns on protocol 30. Error codes are read from diagnostic
//! events, as in contracts/guard/tests/rescue_auth.rs.

extern crate std;

use crate::{Account, AccountClient};
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    testutils::Events as _,
    xdr::{
        HashIdPreimage, HashIdPreimageSorobanAuthorizationWithAddress, InvokeContractArgs, Limits, ScVal,
        SorobanAddressCredentials, SorobanAddressCredentialsWithDelegates, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, SorobanDelegateSignature,
        StringM, VecM, WriteXdr,
    },
    Address, Bytes, BytesN, Env, IntoVal, TryFromVal, Val, Vec,
};
use std::cell::Cell;

// ---------- test contracts ----------

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum KeyErr {
    Never = 1,
}

#[contracttype]
enum KeyOwnerKey {
    Pk,
}

/// One ed25519 key, Signature = BytesN<64> over the payload.
#[contract]
pub struct KeyOwner;
#[contractimpl]
impl KeyOwner {
    pub fn __constructor(e: Env, pk: BytesN<32>) {
        e.storage().instance().set(&KeyOwnerKey::Pk, &pk);
    }
}
#[contractimpl]
impl CustomAccountInterface for KeyOwner {
    type Signature = BytesN<64>;
    type Error = KeyErr;
    fn __check_auth(e: Env, payload: Hash<32>, sig: BytesN<64>, _c: Vec<Context>) -> Result<(), KeyErr> {
        let pk: BytesN<32> = e.storage().instance().get(&KeyOwnerKey::Pk).unwrap();
        e.crypto().ed25519_verify(&pk, &payload.into(), &sig);
        Ok(())
    }
}

/// Approves anything: a stand-in for the rescue delegate.
#[contract]
pub struct OpenDelegate;
#[contractimpl]
impl CustomAccountInterface for OpenDelegate {
    type Signature = ();
    type Error = KeyErr;
    fn __check_auth(_e: Env, _p: Hash<32>, _s: (), _c: Vec<Context>) -> Result<(), KeyErr> {
        Ok(())
    }
}

/// `act(account)` requires the account's auth, like pool.submit does.
#[contract]
pub struct Target;
#[contractimpl]
impl Target {
    pub fn act(_e: Env, account: Address) {
        account.require_auth();
    }
}

// ---------- world ----------

struct W {
    env: Env,
    key: SigningKey,
    owner: Address,
    delegate: Address,
    account: Address,
    target: Address,
    nonce: Cell<i64>,
}

fn world() -> W {
    let env = Env::default();
    let key = SigningKey::from_bytes(&[42u8; 32]);
    let owner = env.register(KeyOwner, (BytesN::from_array(&env, &key.verifying_key().to_bytes()),));
    let delegate = env.register(OpenDelegate, ());
    let account = env.register(Account, (owner.clone(), Some(delegate.clone())));
    let target = env.register(Target, ());
    W { env, key, owner, delegate, account, target, nonce: Cell::new(1000) }
}

impl W {
    fn next_nonce(&self) -> i64 {
        let n = self.nonce.get();
        self.nonce.set(n + 1);
        n
    }
    fn exp(&self) -> u32 {
        self.env.ledger().sequence() + 100
    }
}

// ---------- entries ----------

fn sc<T: IntoVal<Env, Val>>(env: &Env, v: T) -> ScVal {
    ScVal::try_from_val(env, &v.into_val(env)).unwrap()
}

fn inv(contract: &Address, fname: &str, args: std::vec::Vec<ScVal>) -> SorobanAuthorizedInvocation {
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract.clone().into(),
            function_name: StringM::try_from(fname).unwrap().into(),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: VecM::default(),
    }
}

/// sha256 of the address-bound preimage (CAP-71), as the host computes it.
fn v2_payload(env: &Env, addr: &Address, nonce: i64, exp: u32, root: &SorobanAuthorizedInvocation) -> [u8; 32] {
    let preimage = HashIdPreimage::SorobanAuthorizationWithAddress(HashIdPreimageSorobanAuthorizationWithAddress {
        network_id: env.ledger().network_id().to_array().into(),
        nonce,
        signature_expiration_ledger: exp,
        address: addr.clone().into(),
        invocation: root.clone(),
    });
    let bytes = preimage.to_xdr(Limits::none()).unwrap();
    env.crypto().sha256(&Bytes::from_slice(env, &bytes)).to_array()
}

fn v2_entry(addr: &Address, nonce: i64, exp: u32, signature: ScVal, root: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressV2(SorobanAddressCredentials {
            address: addr.clone().into(),
            nonce,
            signature_expiration_ledger: exp,
            signature,
        }),
        root_invocation: root,
    }
}

/// The account's own entry (Void signature) and its payload.
fn account_entry(w: &W, account: &Address, root: SorobanAuthorizedInvocation) -> (SorobanAuthorizationEntry, [u8; 32]) {
    let (nonce, exp) = (w.next_nonce(), w.exp());
    let payload = v2_payload(&w.env, account, nonce, exp, &root);
    (v2_entry(account, nonce, exp, ScVal::Void, root), payload)
}

/// The owner's entry: `<account>.__check_auth(payload)`, signed by `key`.
fn owner_entry(w: &W, account: &Address, payload: [u8; 32], key: &SigningKey) -> SorobanAuthorizationEntry {
    let env = &w.env;
    let root = inv(account, "__check_auth", std::vec![sc(env, BytesN::from_array(env, &payload))]);
    let (nonce, exp) = (w.next_nonce(), w.exp());
    let p = v2_payload(env, &w.owner, nonce, exp, &root);
    let sig = sc(env, BytesN::from_array(env, &key.sign(&p).to_bytes()));
    v2_entry(&w.owner, nonce, exp, sig, root)
}

/// Owner path for `root`: the account entry plus the owner entry for its payload.
fn owner_auth(w: &W, account: &Address, root: SorobanAuthorizedInvocation) -> std::vec::Vec<SorobanAuthorizationEntry> {
    let (a, payload) = account_entry(w, account, root);
    std::vec![a, owner_entry(w, account, payload, &w.key)]
}

fn delegated_entry(w: &W, account: &Address, delegate: &Address, root: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressWithDelegates(SorobanAddressCredentialsWithDelegates {
            address_credentials: SorobanAddressCredentials {
                address: account.clone().into(),
                nonce: w.next_nonce(),
                signature_expiration_ledger: w.exp(),
                signature: ScVal::Void,
            },
            delegates: std::vec![SorobanDelegateSignature {
                address: delegate.clone().into(),
                signature: ScVal::Void,
                nested_delegates: VecM::default(),
            }]
            .try_into()
            .unwrap(),
        }),
        root_invocation: root,
    }
}

fn act_root(w: &W) -> SorobanAuthorizedInvocation {
    inv(&w.target, "act", std::vec![sc(&w.env, w.account.clone())])
}

fn pause_root(w: &W, paused: bool) -> SorobanAuthorizedInvocation {
    inv(&w.account, "set_paused", std::vec![sc(&w.env, paused)])
}

fn act(w: &W) -> bool {
    TargetClient::new(&w.env, &w.target).try_act(&w.account).is_ok()
}

fn diag(env: &Env) -> std::vec::Vec<std::string::String> {
    env.host().get_diagnostic_events().unwrap().0.iter().map(|e| std::format!("{e}")).collect()
}

fn assert_code(env: &Env, code: u32, label: &str) {
    let needle = std::format!("Error(Contract, #{code})");
    let events = diag(env);
    assert!(events.iter().any(|e| e.contains(&needle)), "[{label}] expected {needle} in diagnostic events:\n{}", events.join("\n"));
}

fn set_paused(w: &W, paused: bool) {
    w.env.set_auths(&owner_auth(w, &w.account, pause_root(w, paused)));
    AccountClient::new(&w.env, &w.account).set_paused(&paused);
}

// ---------- owner path ----------

#[test]
fn owner_entry_for_this_payload_authorizes() {
    let w = world();
    w.env.set_auths(&owner_auth(&w, &w.account, act_root(&w)));
    assert!(act(&w), "owner path with a matching owner entry must succeed");
    assert_eq!(AccountClient::new(&w.env, &w.account).owner(), w.owner);
}

#[test]
fn account_entry_alone_is_refused() {
    let w = world();
    let (a, _) = account_entry(&w, &w.account, act_root(&w));
    w.env.set_auths(&[a]);
    assert!(!act(&w), "no owner entry: the owner's require_auth inside __check_auth must fail");
}

#[test]
fn owner_entry_signed_by_another_key_is_refused() {
    let w = world();
    let (a, payload) = account_entry(&w, &w.account, act_root(&w));
    let stranger = SigningKey::from_bytes(&[7u8; 32]);
    w.env.set_auths(&[a, owner_entry(&w, &w.account, payload, &stranger)]);
    assert!(!act(&w), "an owner entry with a bad signature must fail");
}

#[test]
fn owner_entry_for_another_payload_is_refused() {
    let w = world();
    let (a, _) = account_entry(&w, &w.account, act_root(&w));
    // A real owner authorization, but for a different account entry (other nonce).
    let (_, other_payload) = account_entry(&w, &w.account, act_root(&w));
    w.env.set_auths(&[a, owner_entry(&w, &w.account, other_payload, &w.key)]);
    assert!(!act(&w), "an owner entry is bound to one payload");
}

#[test]
fn owner_entry_for_another_account_is_refused() {
    let w = world();
    // A second account with the same owner: authorizing one must not authorize the other.
    let other = w.env.register(Account, (w.owner.clone(), Some(w.delegate.clone())));
    let (a, payload) = account_entry(&w, &w.account, act_root(&w));
    w.env.set_auths(&[a, owner_entry(&w, &other, payload, &w.key)]);
    assert!(!act(&w), "an owner entry is bound to one account");
}

// ---------- pause ----------

#[test]
fn pause_blocks_delegated_auth_and_resume_restores_it() {
    let w = world();
    let client = AccountClient::new(&w.env, &w.account);
    assert!(!client.paused());

    // Delegated path works while not paused.
    w.env.set_auths(&[delegated_entry(&w, &w.account, &w.delegate, act_root(&w))]);
    assert!(act(&w), "registered delegate, not paused: must succeed");

    set_paused(&w, true);
    assert_eq!(w.env.events().all().events().len(), 1, "set_paused publishes one PausedChanged");
    assert!(client.paused());

    w.env.set_auths(&[delegated_entry(&w, &w.account, &w.delegate, act_root(&w))]);
    assert!(!act(&w), "paused: delegated auth must fail");
    assert_code(&w.env, 103, "paused delegated");

    // The owner path still works while paused.
    w.env.set_auths(&owner_auth(&w, &w.account, act_root(&w)));
    assert!(act(&w), "paused: the owner path still works");

    set_paused(&w, false);
    assert!(!client.paused());
    w.env.set_auths(&[delegated_entry(&w, &w.account, &w.delegate, act_root(&w))]);
    assert!(act(&w), "resumed: delegated auth works again");
}

#[test]
fn set_paused_needs_the_owner() {
    let w = world();
    let client = AccountClient::new(&w.env, &w.account);
    // No auth at all.
    w.env.set_auths(&[]);
    assert!(client.try_set_paused(&true).is_err());
    // Account entry without the owner's.
    let (a, _) = account_entry(&w, &w.account, pause_root(&w, true));
    w.env.set_auths(&[a]);
    assert!(client.try_set_paused(&true).is_err());
    // Signed by a stranger key.
    let (a, payload) = account_entry(&w, &w.account, pause_root(&w, true));
    w.env.set_auths(&[a, owner_entry(&w, &w.account, payload, &SigningKey::from_bytes(&[9u8; 32]))]);
    assert!(client.try_set_paused(&true).is_err());
    assert!(!client.paused());
}

#[test]
fn unknown_delegate_is_refused() {
    let w = world();
    let stranger = w.env.register(OpenDelegate, ());
    w.env.set_auths(&[delegated_entry(&w, &w.account, &stranger, act_root(&w))]);
    assert!(!act(&w));
    assert_code(&w.env, 102, "unknown delegate");
}

#[test]
fn account_without_delegate_refuses_any_delegate() {
    let w = world();
    let twin = w.env.register(Account, (w.owner.clone(), None::<Address>));
    assert_eq!(AccountClient::new(&w.env, &twin).rescue_delegate(), None);
    let root = inv(&w.target, "act", std::vec![sc(&w.env, twin.clone())]);
    w.env.set_auths(&[delegated_entry(&w, &twin, &w.delegate, root.clone())]);
    assert!(TargetClient::new(&w.env, &w.target).try_act(&twin).is_err());
    assert_code(&w.env, 102, "twin delegated");
    // Its owner still can.
    w.env.set_auths(&owner_auth(&w, &twin, root));
    assert!(TargetClient::new(&w.env, &w.target).try_act(&twin).is_ok());
}

/// The /break/ page's attack 8a: `set_paused(true)` with the account's own
/// entry and no owner entry. The owner's `require_auth_for_args` inside
/// `__check_auth` finds nothing, so the call fails with the host's
/// Error(Auth, InvalidAction), no contract error code, and the diagnostic
/// events name the owner as the address with no authorization.
#[test]
fn set_paused_with_the_account_entry_alone_is_an_auth_error() {
    let w = world();
    let (a, _) = account_entry(&w, &w.account, pause_root(&w, true));
    w.env.set_auths(&[a]);
    let got = AccountClient::new(&w.env, &w.account).try_set_paused(&true);
    assert!(got.is_err());
    // The host raises Error(Auth, InvalidAction) in the account's frame, as
    // testnet returns it (the testutils caller sees it rewrapped as a Context error).
    let events = diag(&w.env);
    let owner = std::format!("{:?}", w.owner);
    let hit = events.iter().find(|e| e.contains("Error(Auth, InvalidAction)") && e.contains("Unauthorized function call for address"));
    assert!(hit.is_some_and(|e| e.contains(owner.trim_start_matches("Contract(").trim_end_matches(')'))), "events:\n{}", events.join("\n"));
    assert!(!events.iter().any(|e| e.contains("Error(Contract,")), "no contract error code expected:\n{}", events.join("\n"));
    assert!(!AccountClient::new(&w.env, &w.account).paused());
}
