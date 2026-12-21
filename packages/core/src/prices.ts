// Demo oracle prices.
//
// demo_oracle stamps a price when it is set and anyone may set it
// (contracts/mocks/demo_oracle). Blend rejects prices older than 24h
// (pool/src/pool/pool.rs:126-128), as does the guard (StalePrice 304).

import { type Keypair, xdr } from "@stellar/stellar-sdk";
import { type Chain, fmt7, invoke, read, S7, type Sent, sv, txLink } from "./chain.ts";
import type { Deployment } from "./deployment.ts";

export const XLM_PRICE_0 = 3_000_000n; // $0.30, 7 decimals (as in the spike)
export const PUSD_PRICE = 1n * S7; // $1.00; PUSD stands in for USDC

export type PriceData = { price: bigint; timestamp: bigint };

export function lastPrice(c: Chain, st: Deployment, source: string, asset: string): Promise<PriceData | undefined> {
  return read<PriceData | undefined>(c, source, st.contracts.demo_oracle!, "lastprice", [sv.vec([xdr.ScVal.scvSymbol("Stellar"), sv.addr(asset)])]);
}

export function setPrice(c: Chain, st: Deployment, signer: Keypair, asset: string, price: bigint): Promise<Sent> {
  return invoke(c, signer, st.contracts.demo_oracle!, "set_price", [sv.addr(asset), sv.i128(price)]);
}

/** Maximum price age before ensureFreshPrices re-stamps. */
export const PRICE_REFRESH_AGE_S = 3_600n;

/**
 * If either XLM or PUSD is older than one hour against the latest ledger close
 * time, re-stamp both at their current values. Returns the re-stamp
 * transactions (empty when nothing was stale).
 */
export async function ensureFreshPrices(c: Chain, st: Deployment, signer: Keypair, source: string = signer.publicKey()): Promise<Sent[]> {
  const now = BigInt((await c.server.getLatestLedger()).closeTime);
  const assets = [st.assets.xlm!.sac, st.assets.pusd!.sac];
  const prices = await Promise.all(assets.map((a) => lastPrice(c, st, source, a)));
  let oldest = now;
  for (const p of prices) oldest = p && p.timestamp < oldest ? p.timestamp : p ? oldest : 0n;
  const age = now - oldest;
  if (age <= PRICE_REFRESH_AGE_S) return [];
  c.log(`ensureFreshPrices: oldest price is ${age} s old (limit ${PRICE_REFRESH_AGE_S} s), re-stamping XLM and PUSD`);
  const out: Sent[] = [];
  for (const [i, asset] of assets.entries()) {
    const price = prices[i]?.price ?? (i === 0 ? XLM_PRICE_0 : PUSD_PRICE);
    const r = await setPrice(c, st, signer, asset, price);
    c.log(`  re-stamped ${i === 0 ? "XLM" : "PUSD"} at $${fmt7(price)}: ${txLink(c, r.hash)}`);
    out.push(r);
  }
  return out;
}
