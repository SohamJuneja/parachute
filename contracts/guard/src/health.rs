//! Pure Rust mirror of Blend v2.0.0 health factor math.
//!
//! No Env, no host calls, no storage: plain integers in, plain integers out.
//!
//! Mirrored from blend-capital/blend-contracts-v2 @ v2.0.0
//! (commit c19abee5b9be4f49e0cda9057e87d343e5dcc095):
//!
//! - pool/src/pool/health_factor.rs:27-78 `PositionData::calculate_from_positions`
//!   * oracle scalar = 10^decimals (line 28)
//!   * collateral_base += price.fixed_mul_floor(effective_collateral, reserve.scalar) (lines 46-48)
//!   * liability_base  += price.fixed_mul_ceil(effective_liability, reserve.scalar)   (lines 58-60)
//! - pool/src/pool/health_factor.rs:81-84 `as_health_factor`
//!   * hf = collateral_base.fixed_div_floor(liability_base, oracle_scalar)
//! - pool/src/pool/reserve.rs:40 reserve.scalar = 10^reserve decimals
//! - pool/src/pool/reserve.rs:174-176 d_tokens -> asset: fixed_mul_ceil(d_rate, SCALAR_12)
//! - pool/src/pool/reserve.rs:182-184 b_tokens -> asset: fixed_mul_floor(b_rate, SCALAR_12)
//! - pool/src/pool/reserve.rs:191-194 effective liability: fixed_div_ceil(l_factor, SCALAR_7)
//! - pool/src/pool/reserve.rs:201-204 effective collateral: fixed_mul_floor(c_factor, SCALAR_7)
//! - pool/src/pool/reserve.rs:210-212 asset -> d_tokens (borrow): fixed_div_ceil(d_rate, SCALAR_12)
//! - pool/src/constants.rs:4,7 SCALAR_12 = 1e12 (b_rate, d_rate), SCALAR_7 = 1e7 (c_factor, l_factor)
//! - Rounding: soroban-fixed-point-math 1.3.0 src/i128.rs:23-57 (`div_floor`, `div_ceil`)
//!
//! Difference from Blend: on i128 overflow of an intermediate product Blend retries in I256
//! (soroban-fixed-point-math i128.rs:78-111). This mirror panics instead. Realistic pool
//! magnitudes stay far below that bound.

/// b_rate and d_rate scale (pool/src/constants.rs:4).
pub const SCALAR_12: i128 = 1_000_000_000_000;
/// c_factor and l_factor scale (pool/src/constants.rs:7).
pub const SCALAR_7: i128 = 1_0000000;

/// One reserve's state, as read from Blend `get_reserve` (Reserve.config and Reserve.data).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReserveState {
    /// ReserveConfig.index: position key in Positions maps.
    pub index: u32,
    /// ReserveConfig.decimals: reserve scalar is 10^decimals.
    pub decimals: u32,
    /// ReserveConfig.c_factor, 7 decimals.
    pub c_factor: u32,
    /// ReserveConfig.l_factor, 7 decimals.
    pub l_factor: u32,
    /// ReserveData.b_rate, 12 decimals.
    pub b_rate: i128,
    /// ReserveData.d_rate, 12 decimals.
    pub d_rate: i128,
}

/// A user's Blend positions: (reserve index, token balance) pairs.
#[derive(Clone, Copy, Debug)]
pub struct Positions<'a> {
    /// bToken balances held as collateral (Positions.collateral).
    pub collateral: &'a [(u32, i128)],
    /// dToken balances (Positions.liabilities).
    pub liabilities: &'a [(u32, i128)],
}

/// Oracle prices keyed by reserve index, all with the same `decimals` (SEP-40 `decimals()`).
#[derive(Clone, Copy, Debug)]
pub struct Prices<'a> {
    pub decimals: u32,
    pub by_index: &'a [(u32, i128)],
}

/// Health factor in oracle decimals (1.0 == 10^prices.decimals), exactly as Blend's
/// `as_health_factor` computes it. Returns `i128::MAX` when there are no liabilities
/// (Blend's `is_hf_under` / `is_hf_over` short circuit that case, health_factor.rs:89,102).
///
/// Panics if a reserve with a position has no price, or on i128 overflow.
pub fn health_factor(positions: Positions, reserves: &[ReserveState], prices: Prices) -> i128 {
    let (collateral_base, liability_base) = effective_totals(positions, reserves, prices);
    if liability_base == 0 {
        return i128::MAX;
    }
    let oracle_scalar = pow10(prices.decimals);
    mul_div_floor(collateral_base, oracle_scalar, liability_base)
}

/// (collateral_base, liability_base) in oracle decimals, mirroring health_factor.rs:27-78.
pub fn effective_totals(
    positions: Positions,
    reserves: &[ReserveState],
    prices: Prices,
) -> (i128, i128) {
    let mut collateral_base = 0i128;
    let mut liability_base = 0i128;
    for r in reserves {
        let b = lookup(positions.collateral, r.index).unwrap_or(0);
        let d = lookup(positions.liabilities, r.index).unwrap_or(0);
        if b == 0 && d == 0 {
            continue;
        }
        let price = lookup(prices.by_index, r.index).expect("missing price for reserve");
        let scalar = pow10(r.decimals);
        if b > 0 {
            let asset = mul_div_floor(b, r.b_rate, SCALAR_12);
            let effective = mul_div_floor(asset, i128::from(r.c_factor), SCALAR_7);
            collateral_base = add(collateral_base, mul_div_floor(price, effective, scalar));
        }
        if d > 0 {
            let asset = mul_div_ceil(d, r.d_rate, SCALAR_12);
            let effective = mul_div_ceil(asset, SCALAR_7, i128::from(r.l_factor));
            liability_base = add(liability_base, mul_div_ceil(price, effective, scalar));
        }
    }
    (collateral_base, liability_base)
}

/// dTokens minted for borrowing `amount` underlying (reserve.rs:210-212).
pub fn d_tokens_for_borrow(amount: i128, reserve: &ReserveState) -> i128 {
    mul_div_ceil(amount, SCALAR_12, reserve.d_rate)
}

/// dTokens burnt by a Repay of `amount` underlying (actions.rs:424 calls
/// `to_d_token_down`, reserve.rs:218-220): floor(amount * 1e12 / d_rate).
pub fn d_tokens_burnt_by_repay(amount: i128, reserve: &ReserveState) -> i128 {
    mul_div_floor(amount, SCALAR_12, reserve.d_rate)
}

/// Underlying owed for `d_tokens` (reserve.rs:174-176): ceil(d_tokens * d_rate / 1e12).
pub fn asset_from_d_tokens(d_tokens: i128, reserve: &ReserveState) -> i128 {
    mul_div_ceil(d_tokens, reserve.d_rate, SCALAR_12)
}

/// ceil(x * y / z) for callers outside this module (same rounding as Blend).
pub fn mul_div_up(x: i128, y: i128, z: i128) -> i128 {
    mul_div_ceil(x, y, z)
}

/// floor(x * y / z) for callers outside this module (same rounding as Blend).
pub fn mul_div_down(x: i128, y: i128, z: i128) -> i128 {
    mul_div_floor(x, y, z)
}

fn lookup(pairs: &[(u32, i128)], index: u32) -> Option<i128> {
    pairs.iter().find(|(i, _)| *i == index).map(|(_, v)| *v)
}

fn pow10(decimals: u32) -> i128 {
    10i128.checked_pow(decimals).expect("decimals overflow")
}

fn add(a: i128, b: i128) -> i128 {
    a.checked_add(b).expect("i128 overflow")
}

/// floor(x * y / z), same branches as soroban-fixed-point-math 1.3.0 i128.rs:24-39.
fn mul_div_floor(x: i128, y: i128, z: i128) -> i128 {
    let r = x.checked_mul(y).expect("i128 overflow");
    if r < 0 || (r > 0 && z < 0) {
        let remainder = r.checked_rem_euclid(z).expect("division by zero");
        (r / z) - if remainder > 0 { 1 } else { 0 }
    } else {
        r.checked_div(z).expect("division by zero")
    }
}

/// ceil(x * y / z), same branches as soroban-fixed-point-math 1.3.0 i128.rs:42-57.
fn mul_div_ceil(x: i128, y: i128, z: i128) -> i128 {
    let r = x.checked_mul(y).expect("i128 overflow");
    if r <= 0 || (r > 0 && z < 0) {
        r.checked_div(z).expect("division by zero")
    } else {
        let remainder = r.checked_rem_euclid(z).expect("division by zero");
        (r / z) + if remainder > 0 { 1 } else { 0 }
    }
}
