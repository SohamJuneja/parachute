// Reads shared by the setup and price scripts.

import { xdr } from "@stellar/stellar-sdk";
import { type Deployment, fmt7, read, S7, sv } from "./net.ts";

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
  const xlm = await read<{ price: bigint; timestamp: bigint } | undefined>(st.accounts.admin!, st.contracts.demo_oracle!, "lastprice", [
    sv.vec([xdrSymbol("Stellar"), sv.addr(st.assets.xlm!.sac)]),
  ]);
  console.log(`\n${label}: XLM = $${xlm ? fmt7(xlm.price) : "?"}`);
  for (const [name, v] of Object.entries(hf)) {
    const u = st.users[name]!;
    const tag = u.guard ? `trigger ${fmt7(BigInt(u.guard.trigger!))}` : "no rescue delegate";
    console.log(`  ${name.padEnd(9)} HF ${fmt7(v)}  (${tag})  ${u.account}`);
  }
  return hf;
}

const xdrSymbol = (s: string): xdr.ScVal => xdr.ScVal.scvSymbol(s);
