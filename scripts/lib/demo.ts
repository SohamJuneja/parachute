// Demo helpers shared by the setup, price and keeper scripts. Price logic
// lives in packages/core/src/prices.ts; these bind it to the testnet chain.

import type { Keypair } from "@stellar/stellar-sdk";
import * as core from "../../packages/core/src/index.ts";
import { chain, type Deployment, fmt7, read, sv } from "./net.ts";

export { parse7, PRICE_REFRESH_AGE_S, PUSD_PRICE, XLM_PRICE_0 } from "../../packages/core/src/index.ts";
export type { PriceData } from "../../packages/core/src/index.ts";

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

export function lastPrice(st: Deployment, asset: string): Promise<core.PriceData | undefined> {
  return core.lastPrice(chain, st, st.accounts.admin!, asset);
}

/** set_price(caller = signer, asset, price). Refused with OracleError::LockHeld while another run holds the oracle lock. */
export function setPrice(st: Deployment, signer: Keypair, asset: string, price: bigint): Promise<core.Sent> {
  return core.setPrice(chain, st, signer, asset, price);
}

/** Re-stamps XLM and PUSD when either is older than one hour (and no other run holds the oracle lock). Returns true when it fired. */
export async function ensureFreshPrices(st: Deployment, signer: Keypair): Promise<boolean> {
  return (await core.ensureFreshPrices(chain, st, signer, st.accounts.admin!)).length > 0;
}
