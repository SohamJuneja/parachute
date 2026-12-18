// PUSD funding shared by setup and the demo. PUSD is our own testnet asset
// (it stands in for USDC), so the issuer can mint whatever the demo needs.

import { Asset, type Keypair, Operation } from "@stellar/stellar-sdk";
import { classic, type Deployment, fmt7, invoke, log, read, request, REQ, S7, sv, txLink } from "./net.ts";

const pusdAsset = (st: Deployment) => new Asset(st.assets.pusd!.code, st.assets.pusd!.issuer!);
const asAmount = (v: bigint) => fmt7(v); // classic payment amounts are decimal strings

async function pusdBalance(st: Deployment, who: string): Promise<bigint | undefined> {
  try {
    return await read<bigint>(st.accounts.admin!, st.assets.pusd!.sac, "balance", [sv.addr(who)]);
  } catch {
    return undefined; // a G account without a PUSD trustline
  }
}

/** Gives `kp` a PUSD trustline and tops it up to `target` when it holds less than `min`. */
export async function ensurePusd(st: Deployment, issuer: Keypair, kp: Keypair, label: string, min: bigint, target: bigint): Promise<void> {
  let bal = await pusdBalance(st, kp.publicKey());
  if (bal === undefined) {
    const r = await classic(kp, [Operation.changeTrust({ asset: pusdAsset(st) })], `${label} PUSD trustline`);
    log(`  ${label} PUSD trustline: ${txLink(r.hash)}`);
    bal = 0n;
  }
  if (bal < min) {
    const r = await classic(
      issuer,
      [Operation.payment({ destination: kp.publicKey(), asset: pusdAsset(st), amount: asAmount(target - bal) })],
      `fund ${label}`,
    );
    log(`  ${label} PUSD ${fmt7(bal)} -> ${fmt7(target)}: ${txLink(r.hash)}`);
  }
}

/** The liquidator pays auction bids in PUSD. */
export const LIQUIDATOR_MIN = 3_000n * S7;
export const LIQUIDATOR_TARGET = 5_000n * S7;

export function ensureLiquidatorFunded(st: Deployment, issuer: Keypair, liquidator: Keypair): Promise<void> {
  return ensurePusd(st, issuer, liquidator, "liquidator", LIQUIDATOR_MIN, LIQUIDATOR_TARGET);
}

/**
 * Each demo run borrows 2 x 1,710 PUSD from the pool and leaves it borrowed.
 * When the pool holds less than `min` PUSD, the lender supplies `add` more.
 */
export async function ensurePoolLiquidity(st: Deployment, issuer: Keypair, lender: Keypair, min = 8_000n * S7, add = 20_000n * S7): Promise<void> {
  const pool = st.contracts.pool!;
  const cash = (await pusdBalance(st, pool)) ?? 0n;
  if (cash >= min) return;
  await ensurePusd(st, issuer, lender, "lender", add, add);
  const me = lender.publicKey();
  const r = await invoke(lender, pool, "submit", [sv.addr(me), sv.addr(me), sv.addr(me), sv.vec([request(REQ.SUPPLY, st.assets.pusd!.sac, add)])]);
  log(`  pool held ${fmt7(cash)} PUSD; lender supplied ${fmt7(add)}: ${txLink(r.hash)}`);
}
