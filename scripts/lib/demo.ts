// Demo helpers shared by the setup, price and keeper scripts.

import { type Keypair, xdr } from "@stellar/stellar-sdk";
import { type Deployment, fmt7, invoke, log, read, S7, server, sv, txLink } from "./net.ts";

export const XLM_PRICE_0 = 3_000_000n; // $0.30, 7 decimals (as in the spike)
export const PUSD_PRICE = 1n * S7; // $1.00; PUSD stands in for USDC

/** 7-decimal fixed point from a decimal string, exactly (no floats). */
export function parse7(s: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(s.trim());
  if (!m) throw new Error(`expected a price with at most 7 decimals, got "${s}"`);
  return BigInt(m[1]!) * S7 + BigInt((m[2] ?? "").padEnd(7, "0") || "0");
}

/** HF of each user account, from guard.health (live positions and oracle, 7 decimals). */
export async function healthFactors(st: Deployment): Promise<Record<string, bigint>> {
  const out: Record<string, bigint> = {};
  for (const [name, u] of Object.entries(st.users)) {
    out[name] = await read<bigint>(st.accounts.admin!, st.contracts.guard!, "health", [sv.addr(u.account)]);
  }
  return out;
}

export async function printHealth(st: Deployment, label: string): Promise<Record<string, bigint>> {
  const hf = await healthFactors(st);
  const xlm = await lastPrice(st, st.assets.xlm!.sac);
  console.log(`\n${label}: XLM = $${xlm ? fmt7(xlm.price) : "?"}`);
  for (const [name, v] of Object.entries(hf)) {
    const u = st.users[name]!;
    const tag = u.guard ? `trigger ${fmt7(BigInt(u.guard.trigger!))}` : "no rescue delegate";
    console.log(`  ${name.padEnd(9)} HF ${fmt7(v)}  (${tag})  ${u.account}`);
  }
  return hf;
}

const xdrSymbol = (s: string): xdr.ScVal => xdr.ScVal.scvSymbol(s);

export type PriceData = { price: bigint; timestamp: bigint };

export async function lastPrice(st: Deployment, asset: string): Promise<PriceData | undefined> {
  return read<PriceData | undefined>(st.accounts.admin!, st.contracts.demo_oracle!, "lastprice", [
    sv.vec([xdrSymbol("Stellar"), sv.addr(asset)]),
  ]);
}

/** Maximum price age before ensureFreshPrices re-stamps. */
export const PRICE_REFRESH_AGE_S = 3_600n;

/**
 * demo_oracle stamps a price when it is set (contracts/mocks/demo_oracle), and
 * Blend rejects prices older than 24h (pool/src/pool/pool.rs:126-128), as does
 * the guard (StalePrice 304). If either XLM or PUSD is older than one hour
 * against the latest ledger close time, re-stamp both at their current values.
 * Returns true when it fired.
 */
export async function ensureFreshPrices(st: Deployment, signer: Keypair): Promise<boolean> {
  const now = BigInt((await server.getLatestLedger()).closeTime);
  const assets = [st.assets.xlm!.sac, st.assets.pusd!.sac];
  const prices = await Promise.all(assets.map((a) => lastPrice(st, a)));
  let oldest = now;
  for (const p of prices) oldest = p && p.timestamp < oldest ? p.timestamp : p ? oldest : 0n;
  const age = now - oldest;
  if (age <= PRICE_REFRESH_AGE_S) return false;
  log(`ensureFreshPrices: oldest price is ${age} s old (limit ${PRICE_REFRESH_AGE_S} s), re-stamping XLM and PUSD`);
  for (const [i, asset] of assets.entries()) {
    const price = prices[i]?.price ?? (i === 0 ? XLM_PRICE_0 : PUSD_PRICE);
    const r = await invoke(signer, st.contracts.demo_oracle!, "set_price", [sv.addr(asset), sv.i128(price)]);
    log(`  re-stamped ${i === 0 ? "XLM" : "PUSD"} at $${fmt7(price)}: ${txLink(r.hash)}`);
  }
  return true;
}
