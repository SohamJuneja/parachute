//! Shared harness for the guard integration tests: the vendored Blend v2.0.0
//! pool under SDK 30, the Parachute account, rescue delegate and guard, and
//! auth entries built like stellar/soroban-examples
//! modular_account/src/test.rs:79-106. Not every test file uses every helper.

#![allow(dead_code)]

use ed25519_dalek::{Signer, SigningKey};
use guard::{Guard, GuardClient};
use rescue_delegate::RescueDelegate;
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        HashIdPreimage, HashIdPreimageSorobanAuthorizationWithAddress, InvokeContractArgs, Limits,
        ScVal, SorobanAddressCredentials, SorobanAddressCredentialsWithDelegates,
        SorobanAuthorizationEntry, SorobanAuthorizedFunction, SorobanAuthorizedInvocation,
        SorobanCredentials, SorobanDelegateSignature, StringM, VecM, WriteXdr,
    },
    Address, Bytes, BytesN, Env, IntoVal, String, TryFromVal, Val, Vec,
};
use std::cell::Cell;

// The mainnet copies (vendor/blend-v2.1/SOURCES.md) with --features blend-mainnet.
#[cfg(not(feature = "blend-mainnet"))]
#[allow(clippy::too_many_arguments)]
pub mod pool {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/pool_v2.0.0.wasm");
}
#[cfg(feature = "blend-mainnet")]
#[allow(clippy::too_many_arguments)]
pub mod pool {
    soroban_sdk::contractimport!(file = "../../vendor/blend-v2.1/pool_CBAKAZUE.wasm");
}
// The mainnet copies (vendor/blend-v2.1/SOURCES.md) with --features blend-mainnet.
#[cfg(not(feature = "blend-mainnet"))]
#[allow(clippy::too_many_arguments)]
pub mod backstop {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/backstop_v2.0.0.wasm");
}
#[cfg(feature = "blend-mainnet")]
#[allow(clippy::too_many_arguments)]
pub mod backstop {
    soroban_sdk::contractimport!(file = "../../vendor/blend-v2.1/backstop_CCS4AZ5O.wasm");
}
// The mainnet copies (vendor/blend-v2.1/SOURCES.md) with --features blend-mainnet.
#[cfg(not(feature = "blend-mainnet"))]
#[allow(clippy::too_many_arguments)]
pub mod pool_factory {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/pool-factory_v2.0.0.wasm");
}
#[cfg(feature = "blend-mainnet")]
#[allow(clippy::too_many_arguments)]
pub mod pool_factory {
    soroban_sdk::contractimport!(file = "../../vendor/blend-v2.1/pool-factory_CACUXRNB.wasm");
}

// Mocks: the crates deployed to testnet (contracts/mocks/*). No test takes the
// oracle lock, so set_price is public and its caller argument is unused.
pub use demo_oracle::{DemoOracle, DemoOracleClient};
pub use mock_comet::{MockComet, MockCometClient};

// ---------- world ----------

pub const S7: i128 = 1_0000000;
pub const DAY: u64 = 24 * 60 * 60;
// Request types: Blend v2.0.0 pool/src/pool/actions.rs:23-34.
pub const SUPPLY_COLLATERAL: u32 = 2;
pub const WITHDRAW_COLLATERAL: u32 = 3;
pub const BORROW: u32 = 4;
pub const REPAY: u32 = 5;
pub const DELETE_LIQUIDATION_AUCTION: u32 = 9;

pub struct World {
    pub env: Env,
    pub pool: Address,
    pub oracle: Address,
    pub xlm: Address,
    pub usdc: Address,
    pub nonce: Cell<i64>,
}

impl World {
    pub fn pool(&self) -> pool::Client<'_> {
        pool::Client::new(&self.env, &self.pool)
    }
    pub fn set_xlm(&self, price: i128) {
        DemoOracleClient::new(&self.env, &self.oracle).set_price(&self.oracle, &self.xlm, &price);
    }
    /// demo_oracle stamps a price when it is set, and the pool rejects prices
    /// older than 24h (pool/src/pool/pool.rs:126-128): re-stamp after time jumps.
    pub fn restamp_prices(&self, xlm_price: i128) {
        let oc = DemoOracleClient::new(&self.env, &self.oracle);
        oc.set_price(&oc.address, &self.xlm, &xlm_price);
        oc.set_price(&oc.address, &self.usdc, &1_0000000);
    }
    pub fn usdc_balance(&self, a: &Address) -> i128 {
        TokenClient::new(&self.env, &self.usdc).balance(a)
    }
    pub fn has_auction(&self, user: &Address) -> bool {
        matches!(self.pool().try_get_auction(&0, user), Ok(Ok(_)))
    }
    pub fn next_nonce(&self) -> i64 {
        let n = self.nonce.get() + 1;
        self.nonce.set(n);
        n
    }
}

/// Pool and reserve parameters. The default is the spike's pool: XLM (c 0.75,
/// l 0 = not borrowable) and USDC (c 0.90, l 0.95), 10,000 USDC of lender
/// liquidity, XLM at $0.30.
#[derive(Clone, Copy, Debug)]
pub struct WorldParams {
    pub xlm_c_factor: u32,
    pub usdc_c_factor: u32,
    pub usdc_l_factor: u32,
    pub lender_usdc: i128,
    pub xlm_price: i128,
}

impl Default for WorldParams {
    fn default() -> Self {
        WorldParams { xlm_c_factor: 0_7500000, usdc_c_factor: 0_9000000, usdc_l_factor: 0_9500000, lender_usdc: 10_000 * S7, xlm_price: 0_3000000 }
    }
}

pub fn blend_world() -> World {
    blend_world_with(&WorldParams::default())
}

/// Blend v2.0.0 pool from the vendored wasms, backstop threshold met, status 0.
pub fn blend_world_with(wp: &WorldParams) -> World {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| {
        l.timestamp = 1_750_000_000;
        l.sequence_number = 1_000;
    });
    let admin = Address::generate(&env);
    let blnd = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();

    let comet_id = env.register(MockComet, ());
    let comet = MockCometClient::new(&env, &comet_id);
    comet.set_pool(&(100_000 * S7), &blnd, &(2_000_000 * S7), &usdc, &(50_000 * S7));
    let oracle = env.register(DemoOracle, (Address::generate(&env),));
    let oc = DemoOracleClient::new(&env, &oracle);
    oc.set_assets(&soroban_sdk::vec![&env, xlm.clone(), usdc.clone()]);
    oc.set_price(&oc.address, &xlm, &wp.xlm_price);
    oc.set_price(&oc.address, &usdc, &1_0000000);

    let factory_id = Address::generate(&env);
    let backstop_id = env.register(
        backstop::WASM,
        (comet_id.clone(), Address::generate(&env), blnd.clone(), usdc.clone(), factory_id.clone(), Vec::<(Address, i128)>::new(&env)),
    );
    let pool_hash = env.deployer().upload_contract_wasm(pool::WASM);
    env.register_at(
        &factory_id,
        pool_factory::WASM,
        (pool_factory::PoolInitMeta { backstop: backstop_id.clone(), blnd_id: blnd.clone(), pool_hash },),
    );
    let pool_id = pool_factory::Client::new(&env, &factory_id).deploy(
        &admin,
        &String::from_str(&env, "spike"),
        &BytesN::from_array(&env, &[7u8; 32]),
        &oracle,
        &0_1000000,
        &4,
        &1_0000000,
    );
    let p = pool::Client::new(&env, &pool_id);
    let cfg = |index, c_factor, l_factor, util| pool::ReserveConfig {
        index,
        decimals: 7,
        c_factor,
        l_factor,
        util,
        max_util: 0_9500000,
        r_base: 0_0100000,
        r_one: 0_0500000,
        r_two: 0_5000000,
        r_three: 1_5000000,
        reactivity: 0_0000020,
        supply_cap: 1_000_000_000_000_000_000,
        enabled: true,
    };
    p.queue_set_reserve(&xlm, &cfg(0, wp.xlm_c_factor, 0, 0_5000000));
    p.set_reserve(&xlm);
    p.queue_set_reserve(&usdc, &cfg(1, wp.usdc_c_factor, wp.usdc_l_factor, 0_8500000));
    p.set_reserve(&usdc);

    let depositor = Address::generate(&env);
    comet.mint(&depositor, &(20_000 * S7));
    backstop::Client::new(&env, &backstop_id).deposit(&depositor, &pool_id, &(20_000 * S7));
    p.set_status(&0);

    let lender = Address::generate(&env);
    StellarAssetClient::new(&env, &usdc).mint(&lender, &wp.lender_usdc);
    p.submit(&lender, &lender, &lender, &req(&env, 0, &usdc, wp.lender_usdc));

    World { env, pool: pool_id, oracle, xlm, usdc, nonce: Cell::new(0) }
}

/// A borrower's position. The default is the spike scenario: 10,000 XLM
/// collateral, 1,710 USDC borrowed, 400 USDC kept in the account, 1,000 spare
/// XLM for test 9.
#[derive(Clone, Copy, Debug)]
pub struct PositionParams {
    pub collateral_xlm: i128,
    pub borrow_usdc: i128,
    pub keep_usdc: i128,
}

impl Default for PositionParams {
    fn default() -> Self {
        PositionParams { collateral_xlm: 10_000 * S7, borrow_usdc: 1_710 * S7, keep_usdc: 400 * S7 }
    }
}

pub fn open_position(w: &World, account: &Address) {
    open_position_with(w, account, &PositionParams::default());
}

/// Setup only, mocked auth.
pub fn open_position_with(w: &World, account: &Address, pp: &PositionParams) {
    let env = &w.env;
    env.mock_all_auths();
    StellarAssetClient::new(env, &w.xlm).mint(account, &(pp.collateral_xlm + 1_000 * S7));
    w.pool().submit(account, account, account, &req(env, SUPPLY_COLLATERAL, &w.xlm, pp.collateral_xlm));
    w.pool().submit(account, account, account, &req(env, BORROW, &w.usdc, pp.borrow_usdc));
    if pp.borrow_usdc > pp.keep_usdc {
        TokenClient::new(env, &w.usdc).transfer(account, Address::generate(env), &(pp.borrow_usdc - pp.keep_usdc));
    } else if pp.keep_usdc > pp.borrow_usdc {
        StellarAssetClient::new(env, &w.usdc).mint(account, &(pp.keep_usdc - pp.borrow_usdc));
    }
    assert_eq!(w.usdc_balance(account), pp.keep_usdc);
}

pub fn req(env: &Env, request_type: u32, address: &Address, amount: i128) -> Vec<pool::Request> {
    vec![env, pool::Request { request_type, address: address.clone(), amount }]
}

// ---------- auth entry construction ----------

pub fn sc<T: IntoVal<Env, Val>>(env: &Env, v: T) -> ScVal {
    ScVal::try_from_val(env, &v.into_val(env)).unwrap()
}

pub fn invocation(env: &Env, contract: &Address, fname: &str, args: std::vec::Vec<ScVal>, subs: std::vec::Vec<SorobanAuthorizedInvocation>) -> SorobanAuthorizedInvocation {
    let _ = env;
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract.clone().into(),
            function_name: StringM::try_from(fname).unwrap().into(),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: subs.try_into().unwrap(),
    }
}

/// Root `pool.submit(from, spender, to, requests)`, optionally with the token
/// sub-invocation `token.transfer(spender, pool, amount)` that Blend makes for
/// Supply/SupplyCollateral/Repay (pool/src/pool/submit.rs:237-239).
pub fn submit_invocation(
    w: &World,
    from: &Address,
    spender: &Address,
    to: &Address,
    requests: &Vec<pool::Request>,
    transfer: Option<(&Address, i128)>,
) -> SorobanAuthorizedInvocation {
    let env = &w.env;
    let subs = match transfer {
        Some((token, amount)) => std::vec![invocation(
            env,
            token,
            "transfer",
            std::vec![sc(env, spender.clone()), sc(env, w.pool.clone()), sc(env, amount)],
            std::vec![],
        )],
        None => std::vec![],
    };
    invocation(
        env,
        &w.pool,
        "submit",
        std::vec![sc(env, from.clone()), sc(env, spender.clone()), sc(env, to.clone()), sc(env, requests.clone())],
        subs,
    )
}

/// Keeper-built entry: account credentials with no signature of its own and the
/// given delegates attached (modular_account/src/test.rs:79-106).
pub fn delegated_entry(w: &World, account: &Address, delegates: &[&Address], root: SorobanAuthorizationEntryRoot) -> SorobanAuthorizationEntry {
    let mut ds: std::vec::Vec<SorobanDelegateSignature> = delegates
        .iter()
        .map(|d| SorobanDelegateSignature {
            address: (*d).clone().into(),
            signature: ScVal::Void,
            nested_delegates: VecM::default(),
        })
        .collect();
    ds.sort_by(|a, b| a.address.cmp(&b.address)); // must be sorted, no duplicates
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressWithDelegates(SorobanAddressCredentialsWithDelegates {
            address_credentials: SorobanAddressCredentials {
                address: account.clone().into(),
                nonce: w.next_nonce(),
                signature_expiration_ledger: w.env.ledger().sequence() + 100,
                signature: ScVal::Void,
            },
            delegates: ds.try_into().unwrap(),
        }),
        root_invocation: root,
    }
}
pub type SorobanAuthorizationEntryRoot = SorobanAuthorizedInvocation;

/// Plain address credentials with a Void signature (for OpenAccount).
pub fn open_entry(w: &World, addr: &Address, root: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: addr.clone().into(),
            nonce: w.next_nonce(),
            signature_expiration_ledger: w.env.ledger().sequence() + 100,
            signature: ScVal::Void,
        }),
        root_invocation: root,
    }
}

/// One ed25519 key as a custom account: stands in for the owner's wallet
/// address. contracts/account calls `owner.require_auth_for_args((payload,))`,
/// so any owner `Address` takes the same path (G addresses run on testnet).
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum KeyOwnerErr {
    Never = 1,
}
#[contracttype]
enum KeyOwnerKey {
    Pk,
}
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
    type Error = KeyOwnerErr;
    fn __check_auth(e: Env, payload: Hash<32>, sig: BytesN<64>, _c: Vec<Context>) -> Result<(), KeyOwnerErr> {
        let pk: BytesN<32> = e.storage().instance().get(&KeyOwnerKey::Pk).unwrap();
        e.crypto().ed25519_verify(&pk, &payload.into(), &sig);
        Ok(())
    }
}

pub fn key_owner(env: &Env, key: &SigningKey) -> Address {
    env.register(KeyOwner, (BytesN::from_array(env, &key.verifying_key().to_bytes()),))
}

/// sha256 of the address-bound preimage (CAP-71), as testnet simulation's
/// `sorobanCredentialsAddressV2` entries use.
pub fn v2_payload(env: &Env, addr: &Address, nonce: i64, exp: u32, root: &SorobanAuthorizedInvocation) -> [u8; 32] {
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

pub fn v2_entry(addr: &Address, nonce: i64, exp: u32, signature: ScVal, root: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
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

/// Owner path of contracts/account: the account's entry (Void signature) plus
/// the owner's entry authorizing `<account>.__check_auth(payload)`, signed by
/// `key` (the account's owner is a KeyOwner holding that key).
pub fn owner_entries(w: &World, account: &Address, key: &SigningKey, root: SorobanAuthorizedInvocation) -> std::vec::Vec<SorobanAuthorizationEntry> {
    let env = &w.env;
    let owner = account::AccountClient::new(env, account).owner();
    let (nonce, exp) = (w.next_nonce(), env.ledger().sequence() + 100);
    let payload = v2_payload(env, account, nonce, exp, &root);
    let account_entry = v2_entry(account, nonce, exp, ScVal::Void, root);
    let owner_root = invocation(env, account, "__check_auth", std::vec![sc(env, BytesN::from_array(env, &payload))], std::vec![]);
    let (once, oexp) = (w.next_nonce(), env.ledger().sequence() + 100);
    let sig = key.sign(&v2_payload(env, &owner, once, oexp, &owner_root)).to_bytes();
    let owner_entry = v2_entry(&owner, once, oexp, sc(env, BytesN::from_array(env, &sig)), owner_root);
    std::vec![account_entry, owner_entry]
}

// ---------- diagnostics ----------

pub fn diag_lines(env: &Env) -> std::vec::Vec<std::string::String> {
    env.host().get_diagnostic_events().unwrap().0.iter().map(|e| std::format!("{e}")).collect()
}

/// Runs `f`, which must fail, and returns its diagnostic events. The testutils
/// host resets the diagnostic buffer at each top-level invocation (observed:
/// the count drops between calls), so what is left afterwards is this call's.
pub fn expect_fail<R: std::fmt::Debug>(env: &Env, label: &str, f: impl FnOnce() -> R) -> (R, std::vec::Vec<std::string::String>) {
    let r = f();
    println!("[{label}] caller sees: {r:?}");
    (r, diag_lines(env))
}

pub fn assert_code(events: &[std::string::String], code: u32, label: &str) {
    let needle = std::format!("Error(Contract, #{code})");
    let hit = events.iter().find(|e| e.contains(&needle));
    match hit {
        Some(e) => println!("[{label}] diagnostic: {}", first_line(e)),
        None => {
            for e in events {
                println!("  event: {}", first_line(e));
            }
            panic!("[{label}] expected {needle} in diagnostic events");
        }
    }
}

pub fn first_line(s: &str) -> &str {
    let s = s.lines().next().unwrap_or("");
    if s.len() > 300 { &s[..300] } else { s }
}

pub fn fmt7(v: i128) -> std::string::String {
    let sign = if v < 0 { "-" } else { "" };
    std::format!("{}{}.{:07}", sign, (v / S7).abs(), (v % S7).abs())
}

// ---------- rescue rig ----------

pub const TRIGGER: i128 = 1_0500000;
pub const TARGET: i128 = 1_1500000;
pub const CAP: i128 = 500 * S7;

pub struct Rig {
    pub guard: Address,
    pub delegate: Address,
    pub account: Address,
    pub owner_key: SigningKey,
}

/// Guard, delegate and account for the scenario position, then enforcing mode.
pub fn rig(w: &World) -> Rig {
    rig_with(w, &PositionParams::default(), 30 * DAY, 0_3000000, CAP)
}

/// Same, for any position, interest period, XLM price to re-stamp after it and cap.
pub fn rig_with(w: &World, pp: &PositionParams, interest_secs: u64, xlm_price: i128, cap: i128) -> Rig {
    let env = &w.env;
    let owner_key = SigningKey::from_bytes(&[42u8; 32]);
    let owner = key_owner(env, &owner_key);
    // Guard and delegate reference each other: reserve the guard address first.
    let guard = Address::generate(env);
    let delegate = env.register(RescueDelegate, (guard.clone(), w.pool.clone(), w.usdc.clone()));
    env.register_at(&guard, Guard, (w.pool.clone(), w.usdc.clone(), delegate.clone()));
    let account = env.register(account::Account, (owner, Some(delegate.clone())));
    open_position_with(w, &account, pp);
    GuardClient::new(env, &guard).register(&account, &TRIGGER, &TARGET, &cap);
    env.ledger().with_mut(|l| l.timestamp += interest_secs); // 30 days of interest by default, as in blend_spike
    w.restamp_prices(xlm_price);
    env.set_auths(&[]); // enforcing mode from here on
    Rig { guard, delegate, account, owner_key }
}

/// `usdc.transfer(account, keeper, fee)`: the guard's fee payment.
pub fn fee_invocation(w: &World, account: &Address, keeper: &Address, fee: i128) -> SorobanAuthorizedInvocation {
    let env = &w.env;
    invocation(env, &w.usdc, "transfer", std::vec![sc(env, account.clone()), sc(env, keeper.clone()), sc(env, fee)], std::vec![])
}

/// Everything a keeper attaches for `guard.rescue(account, keeper, amount, fee)`:
/// two entries for the account, both delegated to the rescue delegate
/// (one when fee == 0).
pub fn rescue_entries(w: &World, r: &Rig, keeper: &Address, amount: i128, fee: i128) -> std::vec::Vec<SorobanAuthorizationEntry> {
    let reqs = req(&w.env, REPAY, &w.usdc, amount);
    rescue_entries_for(w, r, keeper, &reqs, amount, fee)
}

/// The requests `guard.rescue` submits while a liquidation auction is live:
/// `[Repay amount, DeleteLiquidationAuction(account, 0)]`.
pub fn auction_requests(w: &World, account: &Address, amount: i128) -> Vec<pool::Request> {
    vec![
        &w.env,
        pool::Request { request_type: REPAY, address: w.usdc.clone(), amount },
        pool::Request { request_type: DELETE_LIQUIDATION_AUCTION, address: account.clone(), amount: 0 },
    ]
}

/// Entries for a rescue during a live auction.
pub fn rescue_entries_auction(w: &World, r: &Rig, keeper: &Address, amount: i128, fee: i128) -> std::vec::Vec<SorobanAuthorizationEntry> {
    let reqs = auction_requests(w, &r.account, amount);
    rescue_entries_for(w, r, keeper, &reqs, amount, fee)
}

/// Entries for whichever request set the guard will build right now.
pub fn rescue_entries_auto(w: &World, r: &Rig, keeper: &Address, amount: i128, fee: i128) -> std::vec::Vec<SorobanAuthorizationEntry> {
    if w.has_auction(&r.account) {
        rescue_entries_auction(w, r, keeper, amount, fee)
    } else {
        rescue_entries(w, r, keeper, amount, fee)
    }
}

pub fn rescue_entries_for(w: &World, r: &Rig, keeper: &Address, reqs: &Vec<pool::Request>, amount: i128, fee: i128) -> std::vec::Vec<SorobanAuthorizationEntry> {
    let reqs = reqs.clone();
    let a = &r.account;
    let mut v = std::vec![delegated_entry(w, a, &[&r.delegate], submit_invocation(w, a, a, a, &reqs, Some((&w.usdc, amount))))];
    if fee > 0 {
        v.push(delegated_entry(w, a, &[&r.delegate], fee_invocation(w, a, keeper, fee)));
    }
    v
}

pub fn print_quote(label: &str, q: &guard::RescueQuote) {
    println!(
        "[{label}] hf={} needed_amount={} amount={} fee_bps={} max_fee={} suggested_fee={} hf_after={}",
        fmt7(q.hf), fmt7(q.needed_amount), fmt7(q.amount), q.fee_bps, fmt7(q.max_fee), fmt7(q.suggested_fee), fmt7(q.hf_after)
    );
}

// ---------- budget ----------

/// Lifts the host budget for the next top-level invocation.
///
/// Why: the testutils host meters debug-only work (diagnostics, recording the
/// authorizations `env.auths()` returns) on a shadow budget whose limit is
/// tied to the real one (soroban-env-host 30.0.1 budget/dimension.rs:145-149;
/// the SDK can only set both at once). A guard rescue against the Blend wasm
/// uses about 38 MB of shadow memory, 46 MB during an auction, over the 40 MiB
/// default, and the auth recorder unwraps that error (auth.rs:1846-1864). On a
/// network a shadow overrun only drops debug output (budget.rs:1426-1448).
/// Real usage is checked against mainnet limits by `assert_fits_mainnet`.
pub fn lift_budget(env: &Env) {
    env.cost_estimate().budget().reset_unlimited();
}

/// Real CPU and memory of the last invocation are within the Mainnet
/// per-invocation limits (soroban-sdk 30.0.0 testutils/cost_estimate.rs:179-192).
/// Caveat: the guard, delegate and account run as native Rust here, which
/// under-counts their CPU (soroban-sdk testutils.rs `cpu_instruction_cost`);
/// Blend runs as its release wasm.
pub fn assert_fits_mainnet(env: &Env, label: &str) -> (u64, u64) {
    use soroban_sdk::testutils::cost_estimate::{InvocationResourceLimits, NetworkInvocationResourceLimits};
    let lim = InvocationResourceLimits::mainnet();
    let b = env.cost_estimate().budget();
    let (cpu, mem) = (b.cpu_instruction_cost(), b.memory_bytes_cost());
    if !label.is_empty() {
        println!("[{label}] cost: cpu {cpu} of {} insns, mem {mem} of {} bytes", lim.instructions, lim.mem_bytes);
    }
    assert!(cpu <= lim.instructions as u64, "[{label}] cpu {cpu} over the mainnet limit");
    assert!(mem <= lim.mem_bytes as u64, "[{label}] mem {mem} over the mainnet limit");
    (cpu, mem)
}
