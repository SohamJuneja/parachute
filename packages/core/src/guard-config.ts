// The guard's configured pool and oracle, and a check that the oracle is the
// pool's own.
//
// The guard stores GuardConfig { pool, oracle, debt_asset, rescue_delegate } in
// instance storage under Key::Config (contracts/guard/src/lib.rs:94-101,
// 225-229, 237-241) and has no getter, so this reads the contract instance entry.
// A unit enum variant of a #[contracttype] is encoded as ScVal::Vec([Symbol])
// (soroban-sdk 30.0.0 contracttype enum encoding), so the key is ["Config"].
//
// Blend v2.0.0 (c19abee5): get_config() returns PoolConfig { oracle,
// min_collateral, bstop_rate, status, max_positions } (pool/src/contract.rs:431-433,
// pool/src/storage.rs:26-32). The oracle is set once at initialization
// (pool/src/pool/config.rs:20-28); update_pool cannot change it
// (pool/src/contract.rs:48), so a check at deploy time stays valid.

import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { type Chain, view } from "./chain.ts";

export type GuardConfig = { pool: string; oracle: string; debt_asset: string; rescue_delegate: string };

const CONFIG_KEY = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Config")]);

/** GuardConfig from a guard contract instance's storage map. */
export function guardConfigFromInstance(storage: xdr.ScMapEntry[] | null | undefined): GuardConfig {
  const want = CONFIG_KEY.toXdr("base64");
  const entry = (storage ?? []).find((e) => e.key.toXdr("base64") === want);
  if (!entry) throw new Error("guard instance storage has no Config entry");
  const cfg = scValToNative(entry.val) as Partial<GuardConfig>;
  for (const k of ["pool", "oracle", "debt_asset", "rescue_delegate"] as const) {
    if (typeof cfg[k] !== "string") throw new Error(`guard Config has no ${k}`);
  }
  return cfg as GuardConfig;
}

/** Reads a deployed guard's GuardConfig from its contract instance entry. */
export async function readGuardConfig(c: Chain, guard: string): Promise<GuardConfig> {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(guard).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  const res = await c.server.getLedgerEntries(key);
  const e = res.entries[0];
  if (!e || e.val.type !== "contractData") throw new Error(`guard ${guard}: no contract instance entry`);
  const v = e.val.contractData.val;
  if (v.type !== "scvContractInstance") throw new Error(`guard ${guard}: instance entry holds ${v.type}`);
  return guardConfigFromInstance(v.instance.storage);
}

export type GuardOracleCheck = { guard: string; pool: string; guardOracle: string; poolOracle: string; ok: boolean };

/**
 * Compares the guard's oracle with its pool's oracle (pool.get_config()).
 * If `pool` is given, the guard must also be configured for that pool.
 */
export async function checkGuardOracle(c: Chain, guard: string, pool?: string): Promise<GuardOracleCheck> {
  const g = await readGuardConfig(c, guard);
  if (pool && g.pool !== pool) throw new Error(`guard ${guard} is configured for pool ${g.pool}, not ${pool}`);
  const p = await view<{ oracle: string }>(c, g.pool, "get_config");
  return { guard, pool: g.pool, guardOracle: g.oracle, poolOracle: p.oracle, ok: g.oracle === p.oracle };
}

/** Throws unless the guard's oracle is its pool's oracle. */
export async function assertGuardOracle(c: Chain, guard: string, pool?: string): Promise<GuardOracleCheck> {
  const r = await checkGuardOracle(c, guard, pool);
  if (!r.ok) throw new Error(`guard ${guard} uses oracle ${r.guardOracle}, but its pool ${r.pool} uses ${r.poolOracle}`);
  return r;
}
