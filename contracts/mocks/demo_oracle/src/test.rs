//! Lock tests. No mock_all_auths: every authorized call gets one MockAuth entry
//! for exactly that address, function and arguments, and the host rejects any
//! require_auth that no entry covers.

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    IntoVal, Val, Vec,
};

struct T {
    env: Env,
    id: Address,
    admin: Address,
    xlm: Address,
}

impl T {
    fn new() -> T {
        let env = Env::default();
        env.ledger().with_mut(|l| {
            l.sequence_number = 1_000;
            l.timestamp = 50_000;
        });
        let admin = Address::generate(&env);
        let id = env.register(DemoOracle, (admin.clone(),));
        let xlm = Address::generate(&env);
        let t = T { env, id, admin, xlm };
        t.list(core::slice::from_ref(&t.xlm));
        t
    }

    /// The admin lists `assets` for set_price (set_assets, the admin's auth only).
    fn list(&self, assets: &[Address]) {
        let v = Vec::from_slice(&self.env, assets);
        self.auth(&self.admin, "set_assets", (v.clone(),).into_val(&self.env));
        self.c().set_assets(&v);
    }

    fn c(&self) -> DemoOracleClient<'_> {
        DemoOracleClient::new(&self.env, &self.id)
    }

    /// Authorizes exactly one call: `who` signs `fn_name(args)` on the oracle.
    fn auth(&self, who: &Address, fn_name: &str, args: Vec<Val>) {
        self.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke { contract: &self.id, fn_name, args, sub_invokes: &[] },
        }]);
    }

    /// No authorization at all for the next calls.
    fn no_auth(&self) {
        self.env.set_auths(&[]);
    }

    fn lock(&self, who: &Address, ttl: u32) -> Result<Lock, OracleError> {
        self.auth(who, "lock", (who.clone(), ttl).into_val(&self.env));
        match self.c().try_lock(who, &ttl) {
            Ok(Ok(l)) => Ok(l),
            Err(Ok(e)) => Err(e),
            other => panic!("unexpected host result: {other:?}"),
        }
    }

    fn renew(&self, who: &Address) -> Result<Lock, OracleError> {
        self.auth(who, "renew", (who.clone(),).into_val(&self.env));
        match self.c().try_renew(who) {
            Ok(Ok(l)) => Ok(l),
            Err(Ok(e)) => Err(e),
            other => panic!("unexpected host result: {other:?}"),
        }
    }

    fn release(&self, who: &Address) -> Result<(), OracleError> {
        self.auth(who, "release", (who.clone(),).into_val(&self.env));
        match self.c().try_release(who) {
            Ok(Ok(())) => Ok(()),
            Err(Ok(e)) => Err(e),
            other => panic!("unexpected host result: {other:?}"),
        }
    }

    /// set_price signed by `who` as caller.
    fn set_as(&self, who: &Address, price: i128) -> Result<(), OracleError> {
        self.auth(who, "set_price", (who.clone(), self.xlm.clone(), price).into_val(&self.env));
        match self.c().try_set_price(who, &self.xlm, &price) {
            Ok(Ok(())) => Ok(()),
            Err(Ok(e)) => Err(e),
            other => panic!("unexpected host result: {other:?}"),
        }
    }

    fn advance(&self, ledgers: u32) {
        self.env.ledger().with_mut(|l| {
            l.sequence_number += ledgers;
            l.timestamp += 5 * ledgers as u64;
        });
    }

    fn price(&self) -> Option<i128> {
        self.c().lastprice(&Asset::Stellar(self.xlm.clone())).map(|p| p.price)
    }
}

#[test]
fn anyone_sets_price_stamped_at_set_time_while_unlocked() {
    let t = T::new();
    let c = t.c();
    t.no_auth(); // set_price needs no authorization while no lock is active
    let stranger = Address::generate(&t.env);
    assert_eq!(c.decimals(), 7);
    assert_eq!(c.lastprice(&Asset::Stellar(t.xlm.clone())), None);
    c.set_price(&stranger, &t.xlm, &0_3000000);
    t.advance(800);
    // The stamp is the set time, not the read time.
    assert_eq!(c.lastprice(&Asset::Stellar(t.xlm.clone())), Some(PriceData { price: 0_3000000, timestamp: 50_000 }));
    assert_eq!(c.lastprice(&Asset::Other(Symbol::new(&t.env, "XLM"))), None);
    assert_eq!(c.try_set_price(&stranger, &t.xlm, &0), Err(Ok(OracleError::NonPositivePrice)));
    assert_eq!(c.try_set_price(&stranger, &t.xlm, &-1), Err(Ok(OracleError::NonPositivePrice)));
}

#[test]
fn acquire_needs_the_holders_auth_and_a_valid_ttl() {
    let t = T::new();
    let a = Address::generate(&t.env);
    assert_eq!(t.c().lock_status(), None);

    // No auth entry for `a`: the host refuses before any state changes.
    t.no_auth();
    assert!(matches!(t.c().try_lock(&a, &40), Err(Err(_))));
    assert_eq!(t.c().lock_status(), None);

    assert_eq!(t.lock(&a, 0), Err(OracleError::BadTtl));
    assert_eq!(t.lock(&a, MAX_LOCK_TTL + 1), Err(OracleError::BadTtl));

    let l = t.lock(&a, 40).unwrap();
    // Exactly one auth was used, for a.lock(a, 40).
    assert_eq!(t.env.auths().len(), 1);
    assert_eq!(t.env.auths()[0].0, a);
    assert_eq!(l, Lock { holder: a.clone(), ttl: 40, expires_ledger: 1_040, since: 1_000 });
    assert_eq!(t.c().lock_status(), Some(l));

    // The holder may take it again (refreshes the expiry), up to the maximum ttl.
    t.advance(10);
    assert_eq!(t.lock(&a, MAX_LOCK_TTL).unwrap().expires_ledger, 1_010 + MAX_LOCK_TTL);
}

#[test]
fn second_holder_is_blocked_until_expiry() {
    let t = T::new();
    let (a, b) = (Address::generate(&t.env), Address::generate(&t.env));
    t.lock(&a, 40).unwrap();
    assert_eq!(t.lock(&b, 40), Err(OracleError::LockHeld));

    // Last ledger of the lock: still held.
    t.advance(39);
    assert_eq!(t.c().lock_status().map(|l| l.holder), Some(a.clone()));
    assert_eq!(t.lock(&b, 40), Err(OracleError::LockHeld));

    // At expires_ledger the lock is treated as free.
    t.advance(1);
    assert_eq!(t.c().lock_status(), None);
    assert_eq!(t.renew(&a), Err(OracleError::NotHolder));
    let l = t.lock(&b, 20).unwrap();
    assert_eq!(l.holder, b);
    assert_eq!(l.expires_ledger, 1_060);
}

#[test]
fn renew_extends_only_for_the_holder() {
    let t = T::new();
    let (a, b) = (Address::generate(&t.env), Address::generate(&t.env));
    t.lock(&a, 40).unwrap();
    t.advance(30);
    assert_eq!(t.renew(&b), Err(OracleError::NotHolder));
    let l = t.renew(&a).unwrap();
    assert_eq!(l.expires_ledger, 1_030 + 40);
    // Past the original expiry, still held thanks to the renewal.
    t.advance(20);
    assert_eq!(t.c().lock_status().map(|l| l.holder), Some(a.clone()));
    assert_eq!(t.lock(&b, 40), Err(OracleError::LockHeld));
    // renew without the holder's auth is refused by the host.
    t.no_auth();
    assert!(matches!(t.c().try_renew(&a), Err(Err(_))));
}

#[test]
fn release_frees_and_is_refused_for_others() {
    let t = T::new();
    let (a, b) = (Address::generate(&t.env), Address::generate(&t.env));
    // Releasing a free lock is a no-op.
    assert_eq!(t.release(&a), Ok(()));
    t.lock(&a, 40).unwrap();
    assert_eq!(t.release(&b), Err(OracleError::NotHolder));
    assert_eq!(t.c().lock_status().map(|l| l.holder), Some(a.clone()));
    assert_eq!(t.release(&a), Ok(()));
    assert_eq!(t.c().lock_status(), None);
    t.lock(&b, 40).unwrap();
    // An expired lock may be cleared by anyone with their own auth.
    t.advance(40);
    assert_eq!(t.release(&a), Ok(()));
    assert_eq!(t.c().lock_status(), None);
}

#[test]
fn set_price_is_refused_for_a_non_holder_while_locked() {
    let t = T::new();
    let (a, b) = (Address::generate(&t.env), Address::generate(&t.env));
    t.lock(&a, 40).unwrap();

    // b, with its own valid auth, is refused while a holds the lock.
    assert_eq!(t.set_as(&b, 0_2250000), Err(OracleError::LockHeld));
    assert_eq!(t.price(), None);

    // Naming the holder as caller without the holder's auth does not work either.
    t.no_auth();
    assert!(matches!(t.c().try_set_price(&a, &t.xlm, &0_2250000), Err(Err(_))));
    assert_eq!(t.price(), None);

    // The holder sets it.
    assert_eq!(t.set_as(&a, 0_2450000), Ok(()));
    assert_eq!(t.price(), Some(0_2450000));

    // After expiry the oracle is public again, no auth needed.
    t.advance(40);
    t.no_auth();
    t.c().set_price(&b, &t.xlm, &0_3000000);
    assert_eq!(t.price(), Some(0_3000000));
}

#[test]
fn upgrade_is_admin_only() {
    let t = T::new();
    // Any valid contract wasm will do as the new code: the vendored Blend pool
    // factory (vendor/blend/SOURCES.md), which has no decimals() function.
    let wasm = include_bytes!("../../../../vendor/blend/v2.0.0/pool-factory_v2.0.0.wasm");
    let hash = t.env.deployer().upload_contract_wasm(soroban_sdk::Bytes::from_slice(&t.env, wasm));
    let stranger = Address::generate(&t.env);

    // The stranger signs upgrade(hash), but the contract asks for the admin.
    t.auth(&stranger, "upgrade", (hash.clone(),).into_val(&t.env));
    assert!(t.c().try_upgrade(&hash).is_err());
    t.no_auth();
    assert!(t.c().try_upgrade(&hash).is_err());
    assert_eq!(t.c().decimals(), 7, "code unchanged");

    // The admin's auth swaps the code in place: the old functions are gone.
    t.auth(&t.admin, "upgrade", (hash.clone(),).into_val(&t.env));
    assert_eq!(t.c().try_upgrade(&hash), Ok(Ok(())));
    assert_eq!(t.env.auths()[0].0, t.admin);
    assert!(t.c().try_decimals().is_err(), "the oracle now runs the new wasm");
}

// ---------- force_release: admin only ----------

impl T {
    /// force_release with `who`'s auth (and no other).
    fn force_release_as(&self, who: &Address) -> Result<Option<Address>, Result<OracleError, soroban_sdk::InvokeError>> {
        self.auth(who, "force_release", ().into_val(&self.env));
        match self.c().try_force_release() {
            Ok(Ok(h)) => Ok(h),
            Ok(Err(e)) => panic!("conversion error: {e:?}"),
            Err(e) => Err(e),
        }
    }
}

#[test]
fn force_release_is_admin_only() {
    let t = T::new();
    let (a, stranger) = (Address::generate(&t.env), Address::generate(&t.env));
    t.lock(&a, 40).unwrap();

    // The holder and a stranger, each with their own auth, are refused: the contract asks for the admin.
    assert!(t.force_release_as(&a).is_err());
    assert!(t.force_release_as(&stranger).is_err());
    t.no_auth();
    assert!(t.c().try_force_release().is_err());
    assert_eq!(t.c().lock_status().map(|l| l.holder), Some(a.clone()), "still locked");

    // The admin frees it.
    assert_eq!(t.force_release_as(&t.admin), Ok(Some(a.clone())));
    assert_eq!(t.env.auths()[0].0, t.admin);
    assert_eq!(t.c().lock_status(), None);
}

#[test]
fn force_release_frees_the_oracle_for_others_and_cools_the_holder_down() {
    let t = T::new();
    let (a, b) = (Address::generate(&t.env), Address::generate(&t.env));
    t.lock(&a, 60).unwrap();
    t.advance(5);
    assert_eq!(t.force_release_as(&t.admin), Ok(Some(a.clone())));

    // Others may set prices and lock at once.
    t.no_auth();
    t.c().set_price(&b, &t.xlm, &0_2000000);
    assert_eq!(t.price(), Some(0_2000000));
    // The released holder cannot take it straight back: its hold counts as used up.
    assert_eq!(t.lock(&a, 40), Err(OracleError::HoldExhausted));
    t.advance(COOLDOWN_LEDGERS - 1);
    assert_eq!(t.lock(&a, 40), Err(OracleError::HoldExhausted));
    t.advance(1);
    assert_eq!(t.lock(&a, 40).map(|l| l.holder), Ok(a.clone()), "a new hold after the cooldown");
}

#[test]
fn force_release_with_no_active_lock_is_a_no_op() {
    let t = T::new();
    let a = Address::generate(&t.env);
    assert_eq!(t.force_release_as(&t.admin), Ok(None));
    t.lock(&a, 10).unwrap();
    t.advance(10);
    assert_eq!(t.force_release_as(&t.admin), Ok(None), "an expired lock is already free");
    // The expired hold was left alone: a's re-lock within the cooldown continues it.
    assert_eq!(t.lock(&a, 10).map(|l| l.since), Ok(1_000));
}

// ---------- hold cap: MAX_HOLD_LEDGERS (120) including renewals, then COOLDOWN_LEDGERS (12) ----------

#[test]
fn a_hold_is_capped_at_120_ledgers_including_renewals() {
    let t = T::new();
    let (a, b) = (Address::generate(&t.env), Address::generate(&t.env));
    let l = t.lock(&a, 40).unwrap();
    assert_eq!((l.since, l.expires_ledger), (1_000, 1_040));
    for (at, want) in [(1_030, 1_070), (1_060, 1_100), (1_090, 1_120), (1_110, 1_120)] {
        t.advance(at - t.env.ledger().sequence());
        let l = t.renew(&a).unwrap();
        assert_eq!(l.expires_ledger, want, "renew at {at}");
        assert_eq!(l.since, 1_000);
    }
    // A lock() by the holder while active continues the hold, also capped.
    assert_eq!(t.lock(&a, 60).unwrap().expires_ledger, 1_120);
    t.advance(1_119 - t.env.ledger().sequence());
    assert_eq!(t.c().lock_status().map(|l| l.holder), Some(a.clone()));
    // At since + 120 it is free: no renewal can keep it.
    t.advance(1);
    assert_eq!(t.c().lock_status(), None);
    assert_eq!(t.renew(&a), Err(OracleError::NotHolder));
    assert_eq!(t.lock(&a, 40), Err(OracleError::HoldExhausted));
    // Someone else can take it at once.
    let lb = t.lock(&b, 40).unwrap();
    assert_eq!((lb.holder, lb.since), (b, 1_120));
}

#[test]
fn after_the_cap_the_oracle_is_free_for_others_for_12_ledgers() {
    let t = T::new();
    let a = Address::generate(&t.env);
    t.lock(&a, 60).unwrap();
    t.advance(50);
    t.renew(&a).unwrap(); // 1_050 + 60 = 1_110
    t.advance(50);
    assert_eq!(t.renew(&a).unwrap().expires_ledger, 1_120);
    t.advance(20); // 1_120: the hold ended
    for _ in 0..COOLDOWN_LEDGERS {
        assert_eq!(t.lock(&a, 40), Err(OracleError::HoldExhausted), "at {}", t.env.ledger().sequence());
        assert_eq!(t.c().lock_status(), None, "free for others");
        t.advance(1);
    }
    // 1_132 = end + 12: a new hold.
    let l = t.lock(&a, 40).unwrap();
    assert_eq!((l.since, l.expires_ledger), (1_132, 1_172));
}

#[test]
fn release_and_relock_within_the_cooldown_is_the_same_hold() {
    let t = T::new();
    let a = Address::generate(&t.env);
    t.lock(&a, 40).unwrap();
    t.advance(30);
    t.release(&a).unwrap();
    assert_eq!(t.c().lock_status(), None);
    // 5 ledgers later, still within 12 of the release: the hold continues from 1_000.
    t.advance(5);
    let l = t.lock(&a, 60).unwrap();
    assert_eq!((l.since, l.expires_ledger), (1_000, 1_095));
    t.advance(55);
    assert_eq!(t.renew(&a).unwrap().expires_ledger, 1_120);
    t.advance(30);
    assert_eq!(t.lock(&a, 40), Err(OracleError::HoldExhausted));
}

#[test]
fn a_relock_after_the_cooldown_starts_a_new_hold() {
    let t = T::new();
    let a = Address::generate(&t.env);
    t.lock(&a, 40).unwrap();
    t.advance(10);
    t.release(&a).unwrap(); // ended at 1_010
    t.advance(COOLDOWN_LEDGERS); // 1_022 = 1_010 + 12
    let l = t.lock(&a, 40).unwrap();
    assert_eq!((l.since, l.expires_ledger), (1_022, 1_062));
    // An expiry (not a release) works the same: ended at 1_062, back at 1_074.
    t.advance(52);
    assert_eq!(t.lock(&a, 40).unwrap().since, 1_074);
}

// ---------- C3: force_release below ledger 120 ----------

#[test]
fn force_release_at_ledger_50_still_cools_the_holder_down() {
    // At ledger 50 the old `since = seq - MAX_HOLD_LEDGERS` saturated to 0, so
    // the cap (0 + 120) lay ahead and the freed holder could lock straight back.
    let t = T::new();
    t.env.ledger().with_mut(|l| l.sequence_number = 40);
    let (a, b) = (Address::generate(&t.env), Address::generate(&t.env));
    t.lock(&a, 60).unwrap();
    t.advance(10);
    assert_eq!(t.env.ledger().sequence(), 50);
    assert_eq!(t.force_release_as(&t.admin), Ok(Some(a.clone())));
    assert_eq!(t.c().lock_status(), None);

    // a is refused for the whole cooldown, ledgers 50..=61.
    for _ in 0..COOLDOWN_LEDGERS {
        assert_eq!(t.lock(&a, 40), Err(OracleError::HoldExhausted), "ledger {}", t.env.ledger().sequence());
        t.advance(1);
    }
    // Others were free all along; a gets a fresh hold at ledger 62.
    assert_eq!(t.env.ledger().sequence(), 50 + COOLDOWN_LEDGERS);
    let l = t.lock(&a, 40).unwrap();
    assert_eq!((l.since, l.expires_ledger), (62, 102));
    t.release(&a).unwrap();
    assert_eq!(t.lock(&b, 10).map(|l| l.holder), Ok(b));
}

#[test]
fn force_release_at_ledger_0_still_cools_the_holder_down() {
    let t = T::new();
    t.env.ledger().with_mut(|l| l.sequence_number = 0);
    let a = Address::generate(&t.env);
    t.lock(&a, 60).unwrap();
    assert_eq!(t.force_release_as(&t.admin), Ok(Some(a.clone())));
    assert_eq!(t.lock(&a, 40), Err(OracleError::HoldExhausted));
    t.advance(COOLDOWN_LEDGERS);
    assert_eq!(t.lock(&a, 40).map(|l| l.since), Ok(COOLDOWN_LEDGERS));
}

// ---------- C2: set_price only for listed assets ----------

#[test]
fn set_price_refuses_an_unlisted_asset_with_a_typed_error() {
    let t = T::new();
    t.no_auth();
    let (stranger, junk, pusd) = (Address::generate(&t.env), Address::generate(&t.env), Address::generate(&t.env));
    assert_eq!(t.c().assets(), Vec::from_slice(&t.env, core::slice::from_ref(&t.xlm)));
    assert_eq!(t.c().try_set_price(&stranger, &junk, &1_0000000), Err(Ok(OracleError::UnknownAsset)));
    assert_eq!(t.c().try_set_price(&stranger, &pusd, &1_0000000), Err(Ok(OracleError::UnknownAsset)));
    assert_eq!(t.c().lastprice(&Asset::Stellar(junk.clone())), None, "nothing was stored");
    // The listed asset still works.
    t.c().set_price(&stranger, &t.xlm, &0_3000000);
    assert_eq!(t.price(), Some(0_3000000));

    // The admin lists PUSD too; junk stays refused.
    t.list(&[t.xlm.clone(), pusd.clone()]);
    t.no_auth();
    t.c().set_price(&stranger, &pusd, &1_0000000);
    assert_eq!(t.c().try_set_price(&stranger, &junk, &1_0000000), Err(Ok(OracleError::UnknownAsset)));
}

#[test]
fn the_lock_holder_cannot_price_an_unlisted_asset_either() {
    let t = T::new();
    let (a, junk) = (Address::generate(&t.env), Address::generate(&t.env));
    t.lock(&a, 40).unwrap();
    t.auth(&a, "set_price", (a.clone(), junk.clone(), 1_0000000i128).into_val(&t.env));
    assert_eq!(t.c().try_set_price(&a, &junk, &1_0000000), Err(Ok(OracleError::UnknownAsset)));
    assert_eq!(t.set_as(&a, 0_2000000), Ok(()));
}

#[test]
fn with_no_list_every_asset_is_refused() {
    let env = Env::default();
    let id = env.register(DemoOracle, (Address::generate(&env),));
    let c = DemoOracleClient::new(&env, &id);
    assert_eq!(c.assets().len(), 0);
    let (caller, xlm) = (Address::generate(&env), Address::generate(&env));
    assert_eq!(c.try_set_price(&caller, &xlm, &1_0000000), Err(Ok(OracleError::UnknownAsset)));
}

#[test]
fn set_assets_is_admin_only() {
    let t = T::new();
    let (a, junk) = (Address::generate(&t.env), Address::generate(&t.env));
    let v = Vec::from_slice(&t.env, core::slice::from_ref(&junk));
    t.auth(&a, "set_assets", (v.clone(),).into_val(&t.env));
    assert!(t.c().try_set_assets(&v).is_err(), "a stranger's auth is not the admin's");
    t.no_auth();
    assert!(t.c().try_set_assets(&v).is_err());
    assert_eq!(t.c().assets(), Vec::from_slice(&t.env, core::slice::from_ref(&t.xlm)), "unchanged");
    t.list(core::slice::from_ref(&junk));
    assert_eq!(t.env.auths()[0].0, t.admin);
    assert_eq!(t.c().assets(), v);
}
