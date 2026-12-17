//! Auth spike: conditional rescue through delegated account auth (Protocol 27
//! `delegate_auth`), against the vendored Blend v2.0.0 pool under SDK 30.
//!
//! Setup (deploying Blend, opening the user's position, registering with the
//! guard) runs under `mock_all_auths`. Every path under test runs in enforcing
//! mode with explicit `SorobanAuthorizationEntry`s built like
//! stellar/soroban-examples modular_account/src/test.rs:79-106.
//! Real error codes are read from diagnostic events (same technique as
//! modular_account/src/test.rs:154-164), because a failed `__check_auth`
//! surfaces to the caller only as `Error(Context, InvalidAction)`.

#![cfg(test)]

use ed25519_dalek::{Signer, SigningKey};
use guard::{Guard, GuardClient, GuardError, RescueReport};
use rescue_delegate::{RescueDelegate, RescueDelegateClient};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl,
    crypto::Hash,
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs, Limits,
        ScVal, SorobanAddressCredentials, SorobanAddressCredentialsWithDelegates,
        SorobanAuthorizationEntry, SorobanAuthorizedFunction, SorobanAuthorizedInvocation,
        SorobanCredentials, SorobanDelegateSignature, StringM, VecM, WriteXdr,
    },
    Address, Bytes, BytesN, Env, IntoVal, String, Symbol, TryFromVal, Val, Vec,
};
use std::cell::Cell;

mod pool {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/pool_v2.0.0.wasm");
}
mod backstop {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/backstop_v2.0.0.wasm");
}
mod pool_factory {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/pool-factory_v2.0.0.wasm");
}

// ---------- mocks (same as blend_spike.rs) ----------

mod mock_comet {
    use soroban_sdk::{contract, contractimpl, contracttype, Address, Env};
    #[contracttype]
    enum Key {
        Supply,
        Underlying(Address),
        Balance(Address),
    }
    #[contract]
    pub struct MockComet;
    #[contractimpl]
    impl MockComet {
        pub fn set_pool(e: Env, supply: i128, blnd: Address, blnd_amt: i128, usdc: Address, usdc_amt: i128) {
            e.storage().instance().set(&Key::Supply, &supply);
            e.storage().instance().set(&Key::Underlying(blnd), &blnd_amt);
            e.storage().instance().set(&Key::Underlying(usdc), &usdc_amt);
        }
        pub fn mint(e: Env, to: Address, amount: i128) {
            let bal = Self::balance(e.clone(), to.clone());
            e.storage().instance().set(&Key::Balance(to), &(bal + amount));
        }
        pub fn get_total_supply(e: Env) -> i128 {
            e.storage().instance().get(&Key::Supply).unwrap_or(0)
        }
        pub fn get_balance(e: Env, token: Address) -> i128 {
            e.storage().instance().get(&Key::Underlying(token)).unwrap_or(0)
        }
        pub fn balance(e: Env, id: Address) -> i128 {
            e.storage().instance().get(&Key::Balance(id)).unwrap_or(0)
        }
        pub fn transfer(e: Env, from: Address, to: Address, amount: i128) {
            from.require_auth();
            let fb = Self::balance(e.clone(), from.clone());
            assert!(amount >= 0 && fb >= amount);
            e.storage().instance().set(&Key::Balance(from), &(fb - amount));
            let tb = Self::balance(e.clone(), to.clone());
            e.storage().instance().set(&Key::Balance(to), &(tb + amount));
        }
    }
}

mod mock_oracle {
    use super::pool::{Asset, PriceData};
    use soroban_sdk::{contract, contractimpl, Address, Env};
    #[contract]
    pub struct MockOracle;
    #[contractimpl]
    impl MockOracle {
        pub fn set_price(e: Env, asset: Address, price: i128) {
            e.storage().instance().set(&asset, &price);
        }
        pub fn decimals(_e: Env) -> u32 {
            7
        }
        pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
            let Asset::Stellar(addr) = asset else { return None };
            let price: Option<i128> = e.storage().instance().get(&addr);
            price.map(|price| PriceData { price, timestamp: e.ledger().timestamp() })
        }
    }
}

/// An account contract that approves anything. Used as a keeper-controlled
/// spender (test 6) and as an unregistered delegate (test 8).
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum OpenErr {
    Never = 1,
}
#[contract]
pub struct OpenAccount;
#[contractimpl]
impl CustomAccountInterface for OpenAccount {
    type Signature = ();
    type Error = OpenErr;
    fn __check_auth(_e: Env, _p: Hash<32>, _s: (), _c: Vec<Context>) -> Result<(), OpenErr> {
        Ok(())
    }
}

/// DESIGN A2: guard and rescue delegate merged into one contract. Minimal on
/// purpose: it only has to show whether the host will call `__check_auth` on a
/// contract that is already on the call stack.
mod merged {
    use super::pool;
    use soroban_sdk::{
        auth::{Context, CustomAccountInterface},
        contract, contracterror, contractimpl, contracttype,
        crypto::Hash,
        vec, Address, Env, Vec,
    };
    #[contracttype]
    enum K {
        Pool,
        Asset,
        Arm(Address),
    }
    #[contracterror]
    #[derive(Copy, Clone, Debug, Eq, PartialEq)]
    #[repr(u32)]
    pub enum MergedErr {
        NotArmed = 401,
    }
    #[contract]
    pub struct MergedGuard;
    #[contractimpl]
    impl MergedGuard {
        pub fn __constructor(e: Env, pool: Address, asset: Address) {
            e.storage().instance().set(&K::Pool, &pool);
            e.storage().instance().set(&K::Asset, &asset);
        }
        pub fn rescue(e: Env, account: Address, amount: i128) {
            e.storage().instance().set(&K::Arm(account.clone()), &amount);
            let p: Address = e.storage().instance().get(&K::Pool).unwrap();
            let a: Address = e.storage().instance().get(&K::Asset).unwrap();
            pool::Client::new(&e, &p).submit(
                &account,
                &account,
                &account,
                &vec![&e, pool::Request { request_type: 5, address: a, amount }],
            );
        }
    }
    #[contractimpl]
    impl CustomAccountInterface for MergedGuard {
        type Signature = ();
        type Error = MergedErr;
        fn __check_auth(e: Env, _p: Hash<32>, _s: (), _c: Vec<Context>) -> Result<(), MergedErr> {
            // Any arm at all is enough for this probe.
            if e.storage().instance().has(&K::Pool) {
                Ok(())
            } else {
                Err(MergedErr::NotArmed)
            }
        }
    }
}

// ---------- world ----------

const S7: i128 = 1_0000000;
const DAY: u64 = 24 * 60 * 60;
const SUPPLY_COLLATERAL: u32 = 2;
const WITHDRAW_COLLATERAL: u32 = 3;
const BORROW: u32 = 4;
const REPAY: u32 = 5;

struct World {
    env: Env,
    pool: Address,
    oracle: Address,
    xlm: Address,
    usdc: Address,
    nonce: Cell<i64>,
}

impl World {
    fn pool(&self) -> pool::Client<'_> {
        pool::Client::new(&self.env, &self.pool)
    }
    fn set_xlm(&self, price: i128) {
        mock_oracle::MockOracleClient::new(&self.env, &self.oracle).set_price(&self.xlm, &price);
    }
    fn usdc_balance(&self, a: &Address) -> i128 {
        TokenClient::new(&self.env, &self.usdc).balance(a)
    }
    fn next_nonce(&self) -> i64 {
        let n = self.nonce.get() + 1;
        self.nonce.set(n);
        n
    }
}

/// The spike's pool: XLM (c 0.75, l 0 = not borrowable) and USDC (c 0.90, l 0.95),
/// backstop threshold met, status 0, 10,000 USDC of lender liquidity.
fn blend_world() -> World {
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

    let comet_id = env.register(mock_comet::MockComet, ());
    let comet = mock_comet::MockCometClient::new(&env, &comet_id);
    comet.set_pool(&(100_000 * S7), &blnd, &(2_000_000 * S7), &usdc, &(50_000 * S7));
    let oracle = env.register(mock_oracle::MockOracle, ());
    let oc = mock_oracle::MockOracleClient::new(&env, &oracle);
    oc.set_price(&xlm, &0_3000000);
    oc.set_price(&usdc, &1_0000000);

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
    p.queue_set_reserve(&xlm, &cfg(0, 0_7500000, 0, 0_5000000));
    p.set_reserve(&xlm);
    p.queue_set_reserve(&usdc, &cfg(1, 0_9000000, 0_9500000, 0_8500000));
    p.set_reserve(&usdc);

    let depositor = Address::generate(&env);
    comet.mint(&depositor, &(20_000 * S7));
    backstop::Client::new(&env, &backstop_id).deposit(&depositor, &pool_id, &(20_000 * S7));
    p.set_status(&0);

    let lender = Address::generate(&env);
    StellarAssetClient::new(&env, &usdc).mint(&lender, &(10_000 * S7));
    p.submit(&lender, &lender, &lender, &req(&env, 0, &usdc, 10_000 * S7));

    World { env, pool: pool_id, oracle, xlm, usdc, nonce: Cell::new(0) }
}

/// Scenario position (setup, mocked auth): 10,000 XLM collateral, 1,710 USDC
/// borrowed, 400 USDC kept in the account, 1,000 spare XLM for test 9.
fn open_position(w: &World, account: &Address) {
    let env = &w.env;
    env.mock_all_auths();
    StellarAssetClient::new(env, &w.xlm).mint(account, &(11_000 * S7));
    w.pool().submit(account, account, account, &req(env, SUPPLY_COLLATERAL, &w.xlm, 10_000 * S7));
    w.pool().submit(account, account, account, &req(env, BORROW, &w.usdc, 1_710 * S7));
    TokenClient::new(env, &w.usdc).transfer(account, &Address::generate(env), &(1_310 * S7));
    assert_eq!(w.usdc_balance(account), 400 * S7);
}

fn req(env: &Env, request_type: u32, address: &Address, amount: i128) -> Vec<pool::Request> {
    vec![env, pool::Request { request_type, address: address.clone(), amount }]
}

// ---------- auth entry construction ----------

fn sc<T: IntoVal<Env, Val>>(env: &Env, v: T) -> ScVal {
    ScVal::try_from_val(env, &v.into_val(env)).unwrap()
}

fn invocation(env: &Env, contract: &Address, fname: &str, args: std::vec::Vec<ScVal>, subs: std::vec::Vec<SorobanAuthorizedInvocation>) -> SorobanAuthorizedInvocation {
    let _ = env;
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract.clone().try_into().unwrap(),
            function_name: StringM::try_from(fname).unwrap().into(),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: subs.try_into().unwrap(),
    }
}

/// Root `pool.submit(from, spender, to, requests)`, optionally with the token
/// sub-invocation `token.transfer(spender, pool, amount)` that Blend makes for
/// Supply/SupplyCollateral/Repay (pool/src/pool/submit.rs:237-239).
fn submit_invocation(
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
fn delegated_entry(w: &World, account: &Address, delegates: &[&Address], root: SorobanAuthorizationEntryRoot) -> SorobanAuthorizationEntry {
    let mut ds: std::vec::Vec<SorobanDelegateSignature> = delegates
        .iter()
        .map(|d| SorobanDelegateSignature {
            address: (*d).clone().try_into().unwrap(),
            signature: ScVal::Void,
            nested_delegates: VecM::default(),
        })
        .collect();
    ds.sort_by(|a, b| a.address.cmp(&b.address)); // must be sorted, no duplicates
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressWithDelegates(SorobanAddressCredentialsWithDelegates {
            address_credentials: SorobanAddressCredentials {
                address: account.clone().try_into().unwrap(),
                nonce: w.next_nonce(),
                signature_expiration_ledger: w.env.ledger().sequence() + 100,
                signature: ScVal::Void,
            },
            delegates: ds.try_into().unwrap(),
        }),
        root_invocation: root,
    }
}
type SorobanAuthorizationEntryRoot = SorobanAuthorizedInvocation;

/// Plain address credentials with a Void signature (for OpenAccount).
fn open_entry(w: &World, addr: &Address, root: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: addr.clone().try_into().unwrap(),
            nonce: w.next_nonce(),
            signature_expiration_ledger: w.env.ledger().sequence() + 100,
            signature: ScVal::Void,
        }),
        root_invocation: root,
    }
}

/// Owner-signed entry: ed25519 over sha256(HashIdPreimage::SorobanAuthorization).
fn owner_entry(w: &World, account: &Address, key: &SigningKey, root: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
    let env = &w.env;
    let nonce = w.next_nonce();
    let exp = env.ledger().sequence() + 100;
    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: env.ledger().network_id().to_array().into(),
        nonce,
        signature_expiration_ledger: exp,
        invocation: root.clone(),
    });
    let bytes = preimage.to_xdr(Limits::none()).unwrap();
    let payload = env.crypto().sha256(&Bytes::from_slice(env, &bytes)).to_array();
    let sig = key.sign(&payload).to_bytes();
    let sig_val = sc(env, BytesN::from_array(env, &sig));
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: account.clone().try_into().unwrap(),
            nonce,
            signature_expiration_ledger: exp,
            signature: sig_val,
        }),
        root_invocation: root,
    }
}

// ---------- diagnostics ----------

fn diag_lines(env: &Env) -> std::vec::Vec<std::string::String> {
    env.host().get_diagnostic_events().unwrap().0.iter().map(|e| std::format!("{e}")).collect()
}

/// Runs `f`, which must fail, and returns its diagnostic events. The testutils
/// host resets the diagnostic buffer at each top-level invocation (observed:
/// the count drops between calls), so what is left afterwards is this call's.
fn expect_fail<R: std::fmt::Debug>(env: &Env, label: &str, f: impl FnOnce() -> R) -> (R, std::vec::Vec<std::string::String>) {
    let r = f();
    println!("[{label}] caller sees: {r:?}");
    (r, diag_lines(env))
}

fn assert_code(events: &[std::string::String], code: u32, label: &str) {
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

fn first_line(s: &str) -> &str {
    let s = s.lines().next().unwrap_or("");
    if s.len() > 300 { &s[..300] } else { s }
}

fn fmt7(v: i128) -> std::string::String {
    std::format!("{}.{:07}", v / S7, (v % S7).abs())
}

// ---------- DESIGN A ----------

#[test]
fn design_a_conditional_rescue_via_delegated_auth() {
    let w = blend_world();
    let env = &w.env;

    let owner_key = SigningKey::from_bytes(&[42u8; 32]);
    let owner_pk = BytesN::from_array(env, &owner_key.verifying_key().to_bytes());

    // Guard and delegate reference each other: reserve the guard address first.
    let guard_id = Address::generate(env);
    let delegate_id = env.register(RescueDelegate, (guard_id.clone(), w.pool.clone(), w.usdc.clone()));
    env.register_at(&guard_id, Guard, (w.pool.clone(), w.oracle.clone(), w.usdc.clone(), delegate_id.clone()));
    let account = env.register(account::Account, (owner_pk, delegate_id.clone()));
    let guard = GuardClient::new(env, &guard_id);
    let delegate = RescueDelegateClient::new(env, &delegate_id);

    open_position(&w, &account);
    guard.register(&account, &1_0500000, &1_1500000, &(500 * S7)); // trigger 1.05, target 1.15, cap 500
    env.ledger().with_mut(|l| l.timestamp += 30 * DAY); // 30 days of interest, as in blend_spike

    // From here on: enforcing mode, no mocks.
    env.set_auths(&[]);
    let keeper_spender = env.register(OpenAccount, ());
    let stranger_delegate = env.register(OpenAccount, ());

    // 1. Healthy at $0.30: the guard refuses with a typed error.
    let r1 = guard.try_rescue(&account);
    println!("[1 healthy] {:?}", r1);
    assert_eq!(r1.err(), Some(Ok(GuardError::HfAboveTrigger)));

    // Price drop to $0.245.
    w.set_xlm(0_2450000);
    let q = guard.quote(&account);
    println!("quote at $0.245: hf={} repay={} predicted hf_after={}", fmt7(q.hf), fmt7(q.repay), fmt7(q.hf_after));
    assert!(q.hf < 1_0500000);

    // 3. Keeper calls pool.submit directly with delegate credentials, no arm.
    let reqs = req(env, REPAY, &w.usdc, q.repay);
    let root = submit_invocation(&w, &account, &account, &account, &reqs, Some((&w.usdc, q.repay)));
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (r, ev) = expect_fail(env, "3 no arm", || w.pool().try_submit(&account, &account, &account, &reqs));
    assert!(r.is_err());
    assert_code(&ev, 201, "3 no arm"); // RescueError::NotArmed

    // 8. Unregistered delegate attached.
    let root = submit_invocation(&w, &account, &account, &account, &reqs, Some((&w.usdc, q.repay)));
    env.set_auths(&[delegated_entry(&w, &account, &[&stranger_delegate], root)]);
    let (r, ev) = expect_fail(env, "8 unknown delegate", || w.pool().try_submit(&account, &account, &account, &reqs));
    assert!(r.is_err());
    assert_code(&ev, 102, "8 unknown delegate"); // AccountError::UnknownDelegate

    // 2. Real rescue: keeper builds the entry from the quote and calls guard.rescue.
    let root = submit_invocation(&w, &account, &account, &account, &reqs, Some((&w.usdc, q.repay)));
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let bal_before = w.usdc_balance(&account);
    let report: RescueReport = guard.rescue(&account);
    // Exact authorization the account gave (read right after the call; any
    // later call resets env.auths()). Delegation is not a separate entry.
    let auths = env.auths();
    let expected_tree = AuthorizedInvocation {
        function: AuthorizedFunction::Contract((
            w.pool.clone(),
            Symbol::new(env, "submit"),
            (account.clone(), account.clone(), account.clone(), reqs.clone()).into_val(env),
        )),
        sub_invocations: std::vec![AuthorizedInvocation {
            function: AuthorizedFunction::Contract((
                w.usdc.clone(),
                Symbol::new(env, "transfer"),
                (account.clone(), w.pool.clone(), q.repay).into_val(env),
            )),
            sub_invocations: std::vec![],
        }],
    };
    assert_eq!(auths, std::vec![(account.clone(), expected_tree)]);
    println!("[2 rescue] env.auths(): account authorized pool.submit(account, account, account, [Repay USDC]) -> usdc.transfer(account, pool, repay)");
    let bal_after = w.usdc_balance(&account);
    println!(
        "[2 rescue] HF {} -> {}, repaid {} USDC, account USDC {} -> {}",
        fmt7(report.hf_before), fmt7(report.hf_after), fmt7(report.repaid), fmt7(bal_before), fmt7(bal_after)
    );
    assert_eq!(bal_before - bal_after, report.repaid);
    assert!(report.hf_before < 1_0500000);
    assert!(report.hf_after >= 1_1500000 || bal_after == 0);
    let arm = delegate.get_arm(&account).unwrap();
    assert!(arm.consumed);
    assert_eq!(arm.amount, report.repaid);

    // 7. Reuse of the consumed arm, directly against the pool.
    let small = req(env, REPAY, &w.usdc, 1 * S7);
    let root = submit_invocation(&w, &account, &account, &account, &small, Some((&w.usdc, 1 * S7)));
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (r, ev) = expect_fail(env, "7 consumed arm", || w.pool().try_submit(&account, &account, &account, &small));
    assert!(r.is_err());
    assert_code(&ev, 203, "7 consumed arm"); // RescueError::ArmConsumed
    // And a second guard.rescue is refused by the guard itself (HF now above trigger).
    env.set_auths(&[]);
    assert_eq!(guard.try_rescue(&account).err(), Some(Ok(GuardError::HfAboveTrigger)));

    // 4-6 need an outstanding arm, which the real guard never leaves behind
    // (it arms and submits in one invocation). Simulate one by mocking only the
    // guard's authorization of `arm`, then attack the delegate directly.
    let armed = 100 * S7;
    env.mock_auths(&[MockAuth {
        address: &guard_id,
        invoke: &MockAuthInvoke {
            contract: &delegate_id,
            fn_name: "arm",
            args: (account.clone(), armed).into_val(env),
            sub_invokes: &[],
        },
    }]);
    delegate.arm(&account, &armed);
    assert!(!delegate.get_arm(&account).unwrap().consumed);

    // 4a. Borrow.
    let borrow = req(env, BORROW, &w.usdc, 10 * S7);
    let root = submit_invocation(&w, &account, &account, &account, &borrow, None);
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (r, ev) = expect_fail(env, "4a borrow", || w.pool().try_submit(&account, &account, &account, &borrow));
    assert!(r.is_err());
    assert_code(&ev, 207, "4a borrow"); // WrongRequestType

    // 4b. WithdrawCollateral.
    let wd = req(env, WITHDRAW_COLLATERAL, &w.xlm, 10 * S7);
    let root = submit_invocation(&w, &account, &account, &account, &wd, None);
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (r, ev) = expect_fail(env, "4b withdraw", || w.pool().try_submit(&account, &account, &account, &wd));
    assert!(r.is_err());
    assert_code(&ev, 207, "4b withdraw");

    // 5. Repay over the armed amount.
    let over = req(env, REPAY, &w.usdc, armed + 1);
    let root = submit_invocation(&w, &account, &account, &account, &over, Some((&w.usdc, armed + 1)));
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (r, ev) = expect_fail(env, "5 over arm", || w.pool().try_submit(&account, &account, &account, &over));
    assert!(r.is_err());
    assert_code(&ev, 209, "5 over arm"); // OverArmed

    // 6a. `to` is the keeper.
    let ok = req(env, REPAY, &w.usdc, armed);
    let root = submit_invocation(&w, &account, &account, &keeper_spender, &ok, Some((&w.usdc, armed)));
    env.set_auths(&[delegated_entry(&w, &account, &[&delegate_id], root)]);
    let (r, ev) = expect_fail(env, "6a to=keeper", || w.pool().try_submit(&account, &account, &keeper_spender, &ok));
    assert!(r.is_err());
    assert_code(&ev, 206, "6a to=keeper"); // WrongParties

    // 6b. `spender` is the keeper (keeper authorizes its own part; the account's
    // part is delegated and must be refused).
    let keeper_root = submit_invocation(&w, &account, &keeper_spender, &account, &ok, Some((&w.usdc, armed)));
    let account_root = submit_invocation(&w, &account, &keeper_spender, &account, &ok, None);
    env.set_auths(&[
        open_entry(&w, &keeper_spender, keeper_root),
        delegated_entry(&w, &account, &[&delegate_id], account_root),
    ]);
    let (r, ev) = expect_fail(env, "6b spender=keeper", || w.pool().try_submit(&account, &keeper_spender, &account, &ok));
    assert!(r.is_err());
    assert_code(&ev, 206, "6b spender=keeper");

    // The outstanding arm is still unconsumed: every refusal rolled back.
    assert!(!delegate.get_arm(&account).unwrap().consumed);

    // 9. Owner's own ed25519-signed submit (supply more collateral) still works.
    let pos_before = w.pool().get_positions(&account).collateral.get(0).unwrap();
    let more = req(env, SUPPLY_COLLATERAL, &w.xlm, 500 * S7);
    let root = submit_invocation(&w, &account, &account, &account, &more, Some((&w.xlm, 500 * S7)));
    env.set_auths(&[owner_entry(&w, &account, &owner_key, root)]);
    w.pool().submit(&account, &account, &account, &more);
    let pos_after = w.pool().get_positions(&account).collateral.get(0).unwrap();
    println!("[9 owner] XLM collateral bTokens {} -> {}", fmt7(pos_before), fmt7(pos_after));
    assert_eq!(pos_after - pos_before, 500 * S7);

    // 9b. Sanity: the same request signed by a different key is refused, so
    // enforcing mode really is on.
    let wrong = SigningKey::from_bytes(&[9u8; 32]);
    let root = submit_invocation(&w, &account, &account, &account, &more, Some((&w.xlm, 500 * S7)));
    env.set_auths(&[owner_entry(&w, &account, &wrong, root)]);
    let (r, ev) = expect_fail(env, "9b wrong key", || w.pool().try_submit(&account, &account, &account, &more));
    assert!(r.is_err());
    let hit = ev.iter().find(|e| e.contains("ed25519") || e.contains("Crypto")).cloned();
    println!("[9b wrong key] diagnostic: {}", hit.as_deref().map(first_line).unwrap_or("(none matched)"));
}

// ---------- DESIGN A2 ----------

#[test]
fn design_a2_merged_guard_and_delegate_reentry() {
    let w = blend_world();
    let env = &w.env;
    let owner_key = SigningKey::from_bytes(&[42u8; 32]);
    let owner_pk = BytesN::from_array(env, &owner_key.verifying_key().to_bytes());

    let merged_id = env.register(merged::MergedGuard, (w.pool.clone(), w.usdc.clone()));
    let account = env.register(account::Account, (owner_pk, merged_id.clone()));
    open_position(&w, &account);
    env.set_auths(&[]);

    let amount = 100 * S7;
    let reqs = req(env, REPAY, &w.usdc, amount);
    let root = submit_invocation(&w, &account, &account, &account, &reqs, Some((&w.usdc, amount)));
    env.set_auths(&[delegated_entry(&w, &account, &[&merged_id], root)]);
    let (r, ev) = expect_fail(env, "A2 merged", || merged::MergedGuardClient::new(env, &merged_id).try_rescue(&account, &amount));
    assert!(r.is_err());
    let reentry = ev.iter().find(|e| e.contains("re-entry")).cloned();
    println!("[A2 merged] diagnostic: {}", reentry.as_deref().map(first_line).unwrap_or("(no re-entry event)"));
    for e in ev.iter().filter(|e| e.contains("error") || e.contains("Error")).take(6) {
        println!("  event: {}", first_line(e));
    }
    assert!(reentry.is_some(), "expected the host to refuse re-entry into the merged contract");
}
