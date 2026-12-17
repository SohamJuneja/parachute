//! Rescue fee curve (pure, no Env).
//!
//! fee_bps rises linearly as HF falls:
//! - `MIN_FEE_BPS` (25) at HF == trigger (and above),
//! - `MAX_FEE_BPS` (200) at HF <= `HF_FLOOR` (1.0000100, Blend's submit floor,
//!   pool/src/pool/submit.rs:187-191),
//! - linear in between, rounded down to a whole bp.
//!
//! All HF values use 7 decimals.

pub const MIN_FEE_BPS: i128 = 25;
pub const MAX_FEE_BPS: i128 = 200;
/// Blend's minimum HF for a submit that leaves liabilities (submit.rs:187-191).
pub const HF_FLOOR: i128 = 1_0000100;
pub const BPS_DENOM: i128 = 10_000;

/// Fee in bps for a position at `hf` whose rescue trigger is `trigger`.
/// Requires `trigger > HF_FLOOR` (the guard enforces it at registration);
/// otherwise returns `MAX_FEE_BPS`.
pub fn fee_bps(hf: i128, trigger: i128) -> i128 {
    if trigger <= HF_FLOOR || hf <= HF_FLOOR {
        return MAX_FEE_BPS;
    }
    if hf >= trigger {
        return MIN_FEE_BPS;
    }
    // hf in (HF_FLOOR, trigger): both differences are positive and < trigger,
    // and (MAX - MIN) is 175, so the product cannot overflow for any i128 trigger
    // below i128::MAX / 175.
    let span = trigger - HF_FLOOR;
    let below = trigger - hf;
    match (MAX_FEE_BPS - MIN_FEE_BPS).checked_mul(below) {
        Some(p) => MIN_FEE_BPS + p / span,
        None => MAX_FEE_BPS,
    }
}

/// fee = amount * bps / 10000, rounded down. None on overflow.
pub fn fee_for(amount: i128, bps: i128) -> Option<i128> {
    amount.checked_mul(bps).map(|p| p / BPS_DENOM)
}

#[cfg(test)]
mod tests {
    use super::*;
    const TRIGGER: i128 = 1_0500000;

    #[test]
    fn at_trigger_is_min() {
        assert_eq!(fee_bps(TRIGGER, TRIGGER), 25);
        assert_eq!(fee_bps(TRIGGER + 1, TRIGGER), 25);
        assert_eq!(fee_bps(2_0000000, TRIGGER), 25);
    }

    #[test]
    fn at_floor_is_max() {
        assert_eq!(fee_bps(HF_FLOOR, TRIGGER), 200);
        assert_eq!(fee_bps(HF_FLOOR - 1, TRIGGER), 200);
        assert_eq!(fee_bps(0_9000000, TRIGGER), 200);
    }

    #[test]
    fn midpoint() {
        // span = 1_0500000 - 1_0000100 = 499_900 (even), midpoint 1_0250050:
        // 25 + 175 * 249_950 / 499_900 = 25 + 87.5 -> 112 (rounded down)
        let mid = (TRIGGER + HF_FLOOR) / 2;
        assert_eq!(mid, 1_0250050);
        assert_eq!(fee_bps(mid, TRIGGER), 112);
    }

    #[test]
    fn monotonic_and_bounded() {
        let mut prev = MIN_FEE_BPS;
        let mut hf = TRIGGER;
        while hf >= HF_FLOOR - 100 {
            let b = fee_bps(hf, TRIGGER);
            assert!(b >= prev && (MIN_FEE_BPS..=MAX_FEE_BPS).contains(&b));
            prev = b;
            hf -= 997;
        }
    }

    #[test]
    fn spike_scenario_hf() {
        // HF 1.0191530 from the auth spike: 25 + 175 * 308_470 / 499_900 = 25 + 107 = 132
        assert_eq!(fee_bps(1_0191530, TRIGGER), 132);
        assert_eq!(fee_for(194_8844548, 132), Some(2_5724748));
    }
}
