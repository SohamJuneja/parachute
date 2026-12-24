// PUSD funding shared by setup and the demo. PUSD is our own testnet asset
// (it stands in for USDC), so the issuer can mint whatever the demo needs.

import { Asset, Keypair, Operation } from "@stellar/stellar-sdk";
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

/** PUSD the lender keeps supplied to the pool. Each demo run (CLI or web) borrows 2 x 1,710 PUSD and leaves it borrowed. */
export const POOL_LIQUIDITY_TARGET = 5_000_000n * S7;
/** Top up when the pool's PUSD cash falls below this. */
export const POOL_LIQUIDITY_FLOOR = 1_000_000n * S7;

/** When the pool holds less than `floor` PUSD, the lender supplies enough to bring it back to `target`. */
export async function ensurePoolLiquidity(
  st: Deployment,
  issuer: Keypair,
  lender: Keypair,
  floor = POOL_LIQUIDITY_FLOOR,
  target = POOL_LIQUIDITY_TARGET,
): Promise<string | undefined> {
  const pool = st.contracts.pool!;
  const cash = (await pusdBalance(st, pool)) ?? 0n;
  if (cash >= floor) return undefined;
  const add = target - cash;
  await ensurePusd(st, issuer, lender, "lender", add, add);
  const me = lender.publicKey();
  const r = await invoke(lender, pool, "submit", [sv.addr(me), sv.addr(me), sv.addr(me), sv.vec([request(REQ.SUPPLY, st.assets.pusd!.sac, add)])]);
  log(`  pool held ${fmt7(cash)} PUSD; lender supplied ${fmt7(add)}: ${txLink(r.hash)}`);
  return r.hash;
}

/** Without the lender and issuer keys nobody can top the pool up, so a run checks there is enough PUSD to borrow. */
export async function requirePoolCash(st: Deployment, need: bigint): Promise<bigint> {
  const cash = (await pusdBalance(st, st.contracts.pool!)) ?? 0n;
  if (cash < need) {
    throw new Error(`the pool holds ${fmt7(cash)} PUSD, less than the ${fmt7(need)} this run borrows; the maintainer tops it up with npm run setup:testnet`);
  }
  return cash;
}

/** XLM the funder supplies, and the PUSD it borrows against it and pays the liquidator. */
export const SELF_FUND_XLM = 28_000n * S7;
export const SELF_FUND_PUSD = 2_000n * S7;

/**
 * Funds a fresh liquidator with PUSD without the issuer key, for demo:full from a clone.
 * A throwaway funder key borrows the PUSD from the pool and pays it to the
 * liquidator, so the liquidator's own pool position stays empty and its fill
 * numbers are the fill alone. Friendbot gives each new account 10,000 XLM, so two
 * more fresh keys are merged into the funder (about 30,000 XLM). It supplies
 * 28,000 XLM and borrows 2,000 PUSD: at XLM $0.225 its HF is
 * 28,000 x 0.225 x 0.75 / (2,000 / 0.95), about 2.2 (c_factor 0.75 and l_factor
 * 0.95, setup-testnet.ts), so the crash never puts it at risk.
 * Returns [label, hash] for every transaction, in order.
 */
export async function selfFundLiquidator(st: Deployment, liq: Keypair, fund: (pub: string) => Promise<string>): Promise<[string, string][]> {
  const funder = Keypair.random();
  const extras = [Keypair.random(), Keypair.random()];
  const out: [string, string][] = [];
  const funded = await Promise.all([funder, ...extras].map((k) => fund(k.publicKey())));
  funded.forEach((h, i) => out.push([i === 0 ? `friendbot funded the funder ${funder.publicKey()}` : `friendbot funded extra key ${i}`, h]));
  const f = funder.publicKey();
  const merge = [...extras.map((k) => Operation.accountMerge({ destination: f, source: k.publicKey() })), Operation.changeTrust({ asset: pusdAsset(st) })];
  out.push(["funder: merged both extra keys (about 30,000 XLM) and added a PUSD trustline", (await classic(funder, merge, "funder merge", extras)).hash]);
  out.push(["liquidator: PUSD trustline", (await classic(liq, [Operation.changeTrust({ asset: pusdAsset(st) })], "liquidator PUSD trustline")).hash]);
  const borrow = await invoke(funder, st.contracts.pool!, "submit", [
    sv.addr(f),
    sv.addr(f),
    sv.addr(f),
    sv.vec([request(REQ.SUPPLY_COLLATERAL, st.assets.xlm!.sac, SELF_FUND_XLM), request(REQ.BORROW, st.assets.pusd!.sac, SELF_FUND_PUSD)]),
  ]);
  out.push([`funder: supplied ${fmt7(SELF_FUND_XLM)} XLM, borrowed ${fmt7(SELF_FUND_PUSD)} PUSD`, borrow.hash]);
  const pay = await classic(funder, [Operation.payment({ destination: liq.publicKey(), asset: pusdAsset(st), amount: asAmount(SELF_FUND_PUSD) })], "pay liquidator");
  out.push([`funder: paid the liquidator ${fmt7(SELF_FUND_PUSD)} PUSD`, pay.hash]);
  return out;
}
