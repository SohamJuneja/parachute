//! Blend v2 compatibility spike.
//!
//! Runs the vendored Blend v2.0.0 release wasms (soroban-sdk 22.0.7, protocol 22)
//! inside the soroban-sdk 30.0.0 testutils host and drives the full lending path:
//! backstop threshold, pool Active (status 0), two reserves with a SEP-40 oracle,
//! lender supply, collateralized borrow, health factor mirror vs Blend, price crash,
//! and a user liquidation auction.
//!
//! Wasm provenance and hashes: vendor/blend/SOURCES.md
//! Blend source references are to blend-capital/blend-contracts-v2 @ v2.0.0.

#![cfg(test)]

use guard::health::{self, Positions, Prices, ReserveState, SCALAR_7};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, Error, String, Vec,
};

mod pool {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/pool_v2.0.0.wasm");
}
mod backstop {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/backstop_v2.0.0.wasm");
}
mod pool_factory {
    soroban_sdk::contractimport!(file = "../../vendor/blend/v2.0.0/pool-factory_v2.0.0.wasm");
}

/// Stand-in for the Comet BLND:USDC 80/20 LP token behind the backstop.
///
/// The backstop calls, on the backstop token:
/// - get_total_supply, get_balance(blnd), get_balance(usdc) in load_pool_backstop_data
///   (backstop/src/backstop/pool.rs:37-40), reached from the pool's set_status
/// - transfer(from, backstop, amount) in execute_deposit (backstop/src/backstop/deposit.rs:19-20)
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
        /// Test helper: set LP total supply and the underlying held by the LP.
        pub fn set_pool(e: Env, supply: i128, blnd: Address, blnd_amt: i128, usdc: Address, usdc_amt: i128) {
            e.storage().instance().set(&Key::Supply, &supply);
            e.storage().instance().set(&Key::Underlying(blnd), &blnd_amt);
            e.storage().instance().set(&Key::Underlying(usdc), &usdc_amt);
        }

        /// Test helper: credit LP tokens.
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
            assert!(amount >= 0 && fb >= amount, "insufficient LP balance");
            e.storage().instance().set(&Key::Balance(from), &(fb - amount));
            let tb = Self::balance(e.clone(), to.clone());
            e.storage().instance().set(&Key::Balance(to), &(tb + amount));
        }
    }
}

/// Minimal SEP-40 price feed. The pool calls exactly two oracle functions:
/// - decimals()                         pool/src/pool/pool.rs:106-107 (load_price_decimals)
/// - lastprice(Asset::Stellar(asset))   pool/src/pool/pool.rs:123-125 (load_price)
///   and rejects prices older than 24h or <= 0 (pool.rs:126-128).
/// Asset and PriceData are the exact spec types exported by the pool wasm.
mod mock_oracle {
    use super::pool::{Asset, PriceData};
    use soroban_sdk::{contract, contractimpl, Address, Env};

    #[contract]
    pub struct MockOracle;

    #[contractimpl]
    impl MockOracle {
        /// Test helper.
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

const S7: i128 = SCALAR_7;
const XLM_PRICE: i128 = 0_3000000; // $0.30, 7 decimals
const USDC_PRICE: i128 = 1_0000000; // $1.00
const MIN_HF: i128 = 1_0000100; // submit.rs:187-191, at 7 oracle decimals
const DAY: u64 = 24 * 60 * 60;

// Request types: pool/src/pool/actions.rs:23-34
const SUPPLY: u32 = 0;
const SUPPLY_COLLATERAL: u32 = 2;
const BORROW: u32 = 4;

fn req(env: &Env, request_type: u32, address: &Address, amount: i128) -> Vec<pool::Request> {
    vec![env, pool::Request { request_type, address: address.clone(), amount }]
}

fn contract_err(code: u32) -> Error {
    Error::from_contract_error(code)
}

/// Reserve parameters: Blend's own integration fixture defaults
/// (test-suites/src/pool.rs:8-24) with per-asset factors from test-suites/src/setup.rs.
fn reserve_config(index: u32, c_factor: u32, l_factor: u32, util: u32) -> pool::ReserveConfig {
    pool::ReserveConfig {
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
    }
}

fn state(r: &pool::Reserve) -> ReserveState {
    ReserveState {
        index: r.config.index,
        decimals: r.config.decimals,
        c_factor: r.config.c_factor,
        l_factor: r.config.l_factor,
        b_rate: r.data.b_rate,
        d_rate: r.data.d_rate,
    }
}

fn pairs(m: &soroban_sdk::Map<u32, i128>) -> std::vec::Vec<(u32, i128)> {
    m.iter().collect()
}

/// Mirror HF for collateral and liabilities given as pairs.
fn hf(coll: &[(u32, i128)], liab: &[(u32, i128)], reserves: &[ReserveState], prices: &[(u32, i128)]) -> i128 {
    health::health_factor(
        Positions { collateral: coll, liabilities: liab },
        reserves,
        Prices { decimals: 7, by_index: prices },
    )
    .unwrap()
}

fn fmt7(v: i128) -> std::string::String {
    format!("{}.{:07}", v / S7, (v % S7).abs())
}

#[test]
fn blend_v2_borrow_crash_liquidation_under_sdk30() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| {
        l.timestamp = 1_750_000_000;
        l.sequence_number = 1_000;
    });

    let admin = Address::generate(&env);
    let lender = Address::generate(&env);
    let user = Address::generate(&env);
    let borrower2 = Address::generate(&env);
    let depositor = Address::generate(&env);
    let emitter = Address::generate(&env);

    let blnd = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();

    // Backstop token: 100k LP backed by 2,000,000 BLND + 50,000 USDC.
    let comet_id = env.register(mock_comet::MockComet, ());
    let comet = mock_comet::MockCometClient::new(&env, &comet_id);
    comet.set_pool(&(100_000 * S7), &blnd, &(2_000_000 * S7), &usdc, &(50_000 * S7));

    let oracle_id = env.register(mock_oracle::MockOracle, ());
    let oracle = mock_oracle::MockOracleClient::new(&env, &oracle_id);
    oracle.set_price(&xlm, &XLM_PRICE);
    oracle.set_price(&usdc, &USDC_PRICE);

    // Backstop and factory reference each other; reserve the factory address first.
    let factory_id = Address::generate(&env);
    let backstop_id = env.register(
        backstop::WASM,
        (
            comet_id.clone(),
            emitter,
            blnd.clone(),
            usdc.clone(),
            factory_id.clone(),
            Vec::<(Address, i128)>::new(&env),
        ),
    );
    let bstop = backstop::Client::new(&env, &backstop_id);
    let pool_hash = env.deployer().upload_contract_wasm(pool::WASM);
    env.register_at(
        &factory_id,
        pool_factory::WASM,
        (pool_factory::PoolInitMeta { backstop: backstop_id.clone(), blnd_id: blnd.clone(), pool_hash },),
    );
    let factory = pool_factory::Client::new(&env, &factory_id);

    let pool_id = factory.deploy(
        &admin,
        &String::from_str(&env, "spike"),
        &BytesN::from_array(&env, &[7u8; 32]),
        &oracle_id,
        &0_1000000, // backstop take rate 10%
        &4,         // max positions
        &1_0000000, // min collateral $1 (oracle decimals)
    );
    let pool = pool::Client::new(&env, &pool_id);
    assert_eq!(pool.get_config().status, 6);

    // Reserves. XLM: collateral only, borrowing disabled by l_factor = 0.
    // USDC: borrowable.
    let xlm_cfg = reserve_config(0, 0_7500000, 0, 0_5000000);
    let usdc_cfg = reserve_config(1, 0_9000000, 0_9500000, 0_8500000);
    pool.queue_set_reserve(&xlm, &xlm_cfg);
    assert_eq!(pool.set_reserve(&xlm), 0);
    pool.queue_set_reserve(&usdc, &usdc_cfg);
    assert_eq!(pool.set_reserve(&usdc), 1);

    // ---- Step 3: backstop threshold and status 0 ----
    // Without backstop deposits the threshold is 0 and set_status(0) is refused.
    assert_eq!(pool.try_set_status(&0).err(), Some(Ok(contract_err(1204)))); // StatusNotAllowed

    let lp_deposit = 20_000 * S7;
    comet.mint(&depositor, &lp_deposit);
    let shares = bstop.deposit(&depositor, &pool_id, &lp_deposit);
    assert_eq!(shares, lp_deposit);
    let pd = bstop.pool_data(&pool_id);
    // Mirror of pool/src/pool/status.rs:129-148
    let (b, u) = (pd.blnd / S7, pd.usdc / S7);
    let threshold = b.saturating_mul(b).saturating_mul(b).saturating_mul(b).saturating_mul(u).saturating_mul(S7)
        / 10_000_000_000_000_000_000_000_000i128;
    println!(
        "backstop pool_data: tokens={} shares={} blnd={} usdc={} q4w_pct={} -> threshold={} (needs >= {})",
        pd.tokens, pd.shares, pd.blnd, pd.usdc, pd.q4w_pct, threshold, S7
    );
    assert!(threshold >= S7);

    pool.set_status(&0);
    assert_eq!(pool.get_config().status, 0);

    // ---- Step 5: lender liquidity, user collateral ----
    let usdc_admin = StellarAssetClient::new(&env, &usdc);
    let xlm_admin = StellarAssetClient::new(&env, &xlm);
    usdc_admin.mint(&lender, &(10_000 * S7));
    pool.submit(&lender, &lender, &lender, &req(&env, SUPPLY, &usdc, 10_000 * S7));

    xlm_admin.mint(&user, &(10_000 * S7));
    pool.submit(&user, &user, &user, &req(&env, SUPPLY_COLLATERAL, &xlm, 10_000 * S7));

    // XLM borrow is disabled: l_factor 0 makes the effective liability division
    // (reserve.rs:191-194) fail, so any XLM borrow aborts.
    let xlm_borrow = pool.try_submit(&user, &user, &user, &req(&env, BORROW, &xlm, 1));
    println!("XLM borrow attempt: {:?}", xlm_borrow);
    assert!(xlm_borrow.is_err());

    let reserves = [state(&pool.get_reserve(&xlm)), state(&pool.get_reserve(&usdc))];
    let prices = [(0u32, XLM_PRICE), (1u32, USDC_PRICE)];
    let coll = pairs(&pool.get_positions(&user).collateral);
    let (coll_base, _) = health::effective_totals(
        Positions { collateral: &coll, liabilities: &[] },
        &reserves,
        Prices { decimals: 7, by_index: &prices },
    )
    .unwrap();
    // Borrow limit in USDC: effective collateral * l_factor / price.
    let limit_usdc = coll_base * i128::from(usdc_cfg.l_factor) / S7 * S7 / USDC_PRICE;
    let borrow_amt = limit_usdc * 80 / 100;
    println!("effective collateral ${} -> USDC borrow limit {} -> borrowing {}", fmt7(coll_base), fmt7(limit_usdc), fmt7(borrow_amt));

    let positions = pool.submit(&user, &user, &user, &req(&env, BORROW, &usdc, borrow_amt));
    assert_eq!(TokenClient::new(&env, &usdc).balance(&user), borrow_amt);
    let hf_at_borrow = hf(&pairs(&positions.collateral), &pairs(&positions.liabilities), &reserves, &prices);
    println!("HF right after borrow: {}", fmt7(hf_at_borrow));
    assert_eq!(hf_at_borrow, 1_2500000); // 2250 / (1710 / 0.95) = 1.25

    // ---- Step 6: let interest accrue so b_rate and d_rate move off 1e12 ----
    env.ledger().with_mut(|l| l.timestamp += 30 * DAY);
    let usdc_res = pool.get_reserve(&usdc);
    let reserves = [state(&pool.get_reserve(&xlm)), state(&usdc_res)];
    println!(
        "after 30 days: USDC b_rate={} d_rate={} b_supply={} d_supply={}",
        usdc_res.data.b_rate, usdc_res.data.d_rate, usdc_res.data.b_supply, usdc_res.data.d_supply
    );
    assert!(usdc_res.data.d_rate > 1_000_000_000_000);
    assert!(usdc_res.data.b_rate > 1_000_000_000_000);

    let positions = pool.get_positions(&user);
    let coll = pairs(&positions.collateral);
    let liab = pairs(&positions.liabilities);
    let hf_before_crash = hf(&coll, &liab, &reserves, &prices);
    println!("HF before crash (30 days of interest): {}", fmt7(hf_before_crash));
    assert!(hf_before_crash > S7 && hf_before_crash < 1_2500000);

    // A borrow past the limit: Blend rejects with InvalidHf, the mirror puts it under 1.0.
    let extra = 500 * S7;
    let d_extra = health::d_tokens_for_borrow(extra, &reserves[1]).unwrap();
    let liab_over = [(1u32, liab[0].1 + d_extra)];
    let hf_over = hf(&coll, &liab_over, &reserves, &prices);
    println!("HF if user borrowed {} more: {}", fmt7(extra), fmt7(hf_over));
    assert!(hf_over < S7);
    assert_eq!(
        pool.try_submit(&user, &user, &user, &req(&env, BORROW, &usdc, extra)).err(),
        Some(Ok(contract_err(1205))) // InvalidHf
    );

    // One-stroop boundary: find the largest borrow the mirror allows for a fresh
    // borrower, then check Blend accepts it and rejects one stroop more.
    xlm_admin.mint(&borrower2, &(1_000 * S7));
    pool.submit(&borrower2, &borrower2, &borrower2, &req(&env, SUPPLY_COLLATERAL, &xlm, 1_000 * S7));
    let coll2 = pairs(&pool.get_positions(&borrower2).collateral);
    let hf_for = |amt: i128| hf(&coll2, &[(1, health::d_tokens_for_borrow(amt, &reserves[1]).unwrap())], &reserves, &prices);
    let (mut lo, mut hi) = (1i128, 1_000 * S7);
    while lo < hi {
        let mid = (lo + hi + 1) / 2;
        if hf_for(mid) >= MIN_HF { lo = mid } else { hi = mid - 1 }
    }
    let max_amt = lo;
    let p2 = pool.submit(&borrower2, &borrower2, &borrower2, &req(&env, BORROW, &usdc, max_amt));
    let liab2 = pairs(&p2.liabilities);
    let hf2 = hf(&coll2, &liab2, &reserves, &prices);
    let hf2_plus = hf(&coll2, &[(1, liab2[0].1 + health::d_tokens_for_borrow(1, &reserves[1]).unwrap())], &reserves, &prices);
    println!("boundary: max borrow {} accepted, mirror HF {}; +1 stroop mirror HF {}", fmt7(max_amt), fmt7(hf2), fmt7(hf2_plus));
    assert!(hf2 >= MIN_HF && hf2_plus < MIN_HF);
    assert_eq!(
        pool.try_submit(&borrower2, &borrower2, &borrower2, &req(&env, BORROW, &usdc, 1)).err(),
        Some(Ok(contract_err(1205)))
    );

    // ---- Step 7: XLM drops 25% ----
    let crashed = XLM_PRICE * 75 / 100;
    oracle.set_price(&xlm, &crashed);
    let prices = [(0u32, crashed), (1u32, USDC_PRICE)];
    let hf_after_crash = hf(&coll, &liab, &reserves, &prices);
    println!("HF after XLM -25% (${}): {}", fmt7(crashed), fmt7(hf_after_crash));
    assert!(hf_after_crash < S7);

    // Liquidation percent bounds: user_liquidation_auction.rs:25-27 requires 0 < percent <= 100,
    // and lines 193-201 require post-liquidation HF in [1.03, 1.15]. 50% lands at about 1.06.
    let percent = 50u32;
    let auction = pool.new_auction(&0, &user, &vec![&env, usdc.clone()], &vec![&env, xlm.clone()], &percent);
    let stored = pool.get_auction(&0, &user);
    assert_eq!(stored, auction);
    assert_eq!(stored.block, env.ledger().sequence() + 1);
    let bid = stored.bid.get(usdc.clone()).expect("bid has USDC dTokens");
    let lot = stored.lot.get(xlm.clone()).expect("lot has XLM bTokens");
    assert!(bid > 0 && bid < liab[0].1);
    assert!(lot > 0 && lot < coll[0].1);
    println!("auction(type 0, user): block={} bid USDC dTokens={} lot XLM bTokens={}", stored.block, fmt7(bid), fmt7(lot));

    // Post-liquidation HF per the mirror, inside Blend's [1.03, 1.15] window.
    let hf_post = hf(&[(0, coll[0].1 - lot)], &[(1, liab[0].1 - bid)], &reserves, &prices);
    println!("mirror HF after the quoted liquidation: {}", fmt7(hf_post));
    assert!(hf_post >= 1_0300000 && hf_post <= 1_1500000);
}
