// Liquidator core: creates Blend user-liquidation auctions for unprotected
// accounts below HF 1 and fills them once the mirror says the fill pays.
//
// Blend v2.0.0 (pool/src):
// - new_auction(auction_type, user, bid, lot, percent), type 0 = user liquidation
//   (contract.rs:564-578, auctions/auction.rs:18-22). It needs no auth.
// - the user must have HF < 1: liability_base > collateral_base
//   (auctions/user_liquidation_auction.rs:49-52)
// - a partial liquidation must leave HF in [1.03, 1.15]: over 1.15 is
//   InvalidLiqTooLarge (1213), under 1.03 InvalidLiqTooSmall (1214)
//   (auctions/user_liquidation_auction.rs:192-200)
// - fill: request type 6 with `amount` = percent filled (pool/actions.rs:207-214).
//   Lot and bid move to the filler (user_liquidation_auction.rs:215-216).
// - health is checked once, at the end of submit, and only if `from` still has
//   liabilities (pool/submit.rs:187-197). So one submit of
//   [fill 6, repay 5, withdraw collateral 3] works for a filler with no collateral:
//   the repay over-pay is refunded (actions.rs:424-431) and the withdraw is
//   capped at the position (actions.rs:372-376).

import { Address, type Keypair, scValToNative } from "@stellar/stellar-sdk";
import { type AuctionData, type FillQuote, mulCeil, mulFloor, quoteFill, SCALAR_12, SCALAR_7, usd } from "./auction.ts";
import { type Chain, fmt7, invoke, parse7, read, request, REQ, S7, sv, TxFailed, txLink } from "./chain.ts";
import type { Deployment } from "./deployment.ts";
import { ErrorNamer, fmtErrors } from "./errors.ts";
import { healthFactor, readMarket, readPositions } from "./market.ts";
import type { Watched } from "./rescuer.ts";

export const USER_LIQUIDATION = 0;
const HF_ONE = 10_000_000n;

export type Created = { name: string; user: string; hash: string; percent: number; window: [number, number]; auction: AuctionData };
export type Filled = {
  name: string;
  user: string;
  hash: string;
  ledger: number;
  k: number;
  lotXlm: bigint;
  bidPaid: bigint;
  xlmPrice: bigint;
  realised: bigint;
  mirror: FillQuote;
  networkFee: bigint;
};
export type PassResult = { created: Created[]; filled: Filled[]; waiting: { name: string; quote: FillQuote }[] };

/** A MIN_PROFIT_USD string (default 0.50) as 7-decimal USD. */
export function parseMinProfit(raw = "0.50"): bigint {
  try {
    return parse7(raw);
  } catch {
    throw new Error(`MIN_PROFIT_USD must be a decimal number, got "${raw}"`);
  }
}

export function decodeAuction(v: unknown): AuctionData {
  const a = v as { bid: Record<string, bigint>; lot: Record<string, bigint>; block: number | bigint };
  const fix = (t: Record<string, bigint>) => Object.fromEntries(Object.entries(t).map(([k, x]) => [k, BigInt(x)]));
  return { bid: fix(a.bid), lot: fix(a.lot), block: Number(a.block) };
}

const contractCode = (e: unknown): number | undefined => {
  const m = /Error\(Contract, #(\d+)\)/.exec(e instanceof Error ? e.message : String(e));
  return m ? Number(m[1]) : undefined;
};

export class Liquidator {
  readonly chain: Chain;
  readonly st: Deployment;
  readonly kp: Keypair;
  readonly me: string;
  readonly minProfit: bigint;
  readonly namer: ErrorNamer;

  constructor(chain: Chain, st: Deployment, kp: Keypair, minProfit: bigint) {
    this.chain = chain;
    this.st = st;
    this.kp = kp;
    this.me = kp.publicKey();
    this.minProfit = minProfit;
    this.namer = new ErrorNamer(st);
  }

  private get pool(): string {
    return this.st.contracts.pool!;
  }
  private get xlm(): string {
    return this.st.assets.xlm!.sac;
  }
  private get pusd(): string {
    return this.st.assets.pusd!.sac;
  }

  async getAuction(user: string): Promise<AuctionData | undefined> {
    try {
      return decodeAuction(await read(this.chain, this.me, this.pool, "get_auction", [sv.u32(USER_LIQUIDATION), sv.addr(user)]));
    } catch {
      return undefined; // Blend panics when there is no auction for the user
    }
  }

  private newAuctionArgs(user: string, percent: number) {
    return [sv.u32(USER_LIQUIDATION), sv.addr(user), sv.vec([sv.addr(this.pusd)]), sv.vec([sv.addr(this.xlm)]), sv.u32(percent)];
  }

  /** Simulates new_auction: "ok" or the Blend error code. */
  private async trial(user: string, percent: number): Promise<"ok" | number> {
    try {
      await read(this.chain, this.me, this.pool, "new_auction", this.newAuctionArgs(user, percent));
      return "ok";
    } catch (e) {
      const code = contractCode(e);
      if (code === undefined) throw e;
      return code;
    }
  }

  /**
   * The valid percents form one interval: a bigger liquidation leaves a higher
   * post-liquidation HF, which must land in [1.03, 1.15]. Binary search both
   * edges by simulation and take the largest valid percent (the liquidator's
   * choice: the most collateral at the same discount).
   */
  async choosePercent(user: string): Promise<{ percent: number; window: [number, number] }> {
    const isTooLarge = async (p: number) => (await this.trial(user, p)) === 1213;
    const isTooSmall = async (p: number) => (await this.trial(user, p)) === 1214;
    let hi: number;
    if (!(await isTooLarge(100))) {
      hi = 100;
    } else {
      let lo = 0; // not too large (vacuously)
      let up = 100; // too large
      while (up - lo > 1) {
        const mid = (lo + up) >> 1;
        if (await isTooLarge(mid)) up = mid;
        else lo = mid;
      }
      hi = lo;
    }
    if (hi < 1) throw new Error("every percent leaves HF above 1.15 (InvalidLiqTooLarge 1213)");
    const top = await this.trial(user, hi);
    if (top !== "ok") throw new Error(`no valid percent: ${hi}% gives ${this.namer.name(this.pool, top).name}`);
    let lo = 1;
    if (await isTooSmall(1)) {
      let a = 1; // too small
      let b = hi; // valid
      while (b - a > 1) {
        const mid = (a + b) >> 1;
        if (await isTooSmall(mid)) a = mid;
        else b = mid;
      }
      lo = b;
    }
    return { percent: hi, window: [lo, hi] };
  }

  async createAuction(w: Watched): Promise<Created> {
    const log = this.chain.log;
    const { percent, window } = await this.choosePercent(w.account);
    log(`  ${w.name}: valid percents ${window[0]}..${window[1]} (post-HF 1.03..1.15), using ${percent}`);
    const r = await invoke(this.chain, this.kp, this.pool, "new_auction", this.newAuctionArgs(w.account, percent));
    const auction = decodeAuction(scValToNative(r.ret!));
    log(`  ${w.name}: auction created at block ${auction.block}: ${txLink(this.chain, r.hash)}`);
    log(`    lot ${fmtTokens(auction.lot, this.st)}  bid ${fmtTokens(auction.bid, this.st)}`);
    return { name: w.name, user: w.account, hash: r.hash, percent, window, auction };
  }

  /** Quote at the next ledger and fill when the profit reaches minProfit. */
  async tryFill(w: Watched, auction: AuctionData): Promise<Filled | FillQuote> {
    const log = this.chain.log;
    const m = await readMarket(this.chain, this.st, this.me);
    const latest = (await this.chain.server.getLatestLedger()).sequence;
    const k = latest + 1 - auction.block;
    if (k < 0) return quoteFill(auction, 0, m);
    const q = quoteFill(auction, k, m);
    if (q.profit < this.minProfit) return q;

    log(`  ${w.name}: k=${k} profit ${usd(q.profit)} >= ${usd(this.minProfit)}: filling`);
    const bidD = auction.bid[this.pusd] ?? 0n;
    const lotB = auction.lot[this.xlm] ?? 0n;
    // Repay the whole bid plus 1 PUSD of slack (refunded); withdraw the whole lot (capped).
    const repay = mulCeil(bidD, m.dRate[this.pusd]!, SCALAR_12) + S7;
    const withdraw = mulFloor(lotB, m.bRate[this.xlm]!, SCALAR_12) + S7;
    const [pusdBefore, xlmBefore] = await this.balances();
    let sent;
    try {
      sent = await invoke(this.chain, this.kp, this.pool, "submit", [
        sv.addr(this.me),
        sv.addr(this.me),
        sv.addr(this.me),
        sv.vec([request(REQ.FILL_USER_LIQUIDATION, w.account, 100n), request(REQ.REPAY, this.pusd, repay), request(REQ.WITHDRAW_COLLATERAL, this.xlm, withdraw)]),
      ]);
    } catch (e) {
      if (e instanceof TxFailed) throw new Error(`${e.message}: ${fmtErrors(this.namer.fromEvents(e.events))}`);
      const code = contractCode(e);
      throw new Error(`fill failed${code ? `: ${this.namer.name(this.pool, code).name}` : ""}: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
    }
    const [pusdAfter, xlmAfter] = await this.balances();
    const fee = BigInt(sent.feeCharged);
    const kFill = sent.ledger - auction.block;
    const lotXlm = xlmAfter - xlmBefore + fee; // the network fee is paid in XLM too
    const bidPaid = pusdBefore - pusdAfter;
    const xlmPrice = m.price[this.xlm]!;
    const realised = mulFloor(lotXlm, xlmPrice, SCALAR_7) - mulCeil(bidPaid, m.price[this.pusd]!, SCALAR_7);
    const mirror = quoteFill(auction, kFill, await readMarket(this.chain, this.st, this.me));
    const left = await readPositions(this.chain, this.st, this.me, this.me);
    if (Object.keys(left.collateral).length || Object.keys(left.liabilities).length) log(`  note: liquidator positions left: ${JSON.stringify(left, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    return { name: w.name, user: w.account, hash: sent.hash, ledger: sent.ledger, k: kFill, lotXlm, bidPaid, xlmPrice, realised, mirror, networkFee: fee };
  }

  private async balances(): Promise<[bigint, bigint]> {
    return Promise.all([
      read<bigint>(this.chain, this.me, this.pusd, "balance", [sv.addr(this.me)]),
      read<bigint>(this.chain, this.me, this.xlm, "balance", [sv.addr(this.me)]),
    ]);
  }

  /** One pass over the unprotected accounts in `accounts`. */
  async pass(accounts: Watched[]): Promise<PassResult> {
    const log = this.chain.log;
    const out: PassResult = { created: [], filled: [], waiting: [] };
    for (const w of accounts) {
      if (w.delegate) continue;
      try {
        const auction = await this.getAuction(w.account);
        if (auction) {
          const r = await this.tryFill(w, auction);
          if ("hash" in r) {
            out.filled.push(r);
            printFill(this.chain, r);
          } else {
            out.waiting.push({ name: w.name, quote: r });
            log(`  ${w.name}: auction k=${r.k} lot ${usd(r.lotUsd)} bid ${usd(r.bidUsd)} profit ${usd(r.profit)} < ${usd(this.minProfit)}, waiting`);
          }
          continue;
        }
        const hf = await healthFactor(this.chain, this.st, this.me, w.account);
        if (hf >= HF_ONE) {
          log(`  ${w.name}: HF ${fmt7(hf)} >= 1, nothing to liquidate`);
          continue;
        }
        log(`  ${w.name}: HF ${fmt7(hf)} < 1, creating a liquidation auction`);
        out.created.push(await this.createAuction(w));
      } catch (e) {
        log(`  ${w.name}: FAILED: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return out;
  }
}

export function printFill(c: Chain, f: Filled): void {
  c.print(`  fill tx ${f.hash}  ${txLink(c, f.hash)}`);
  c.print(
    `  k=${f.k} (ledger ${f.ledger})  lot received ${fmt7(f.lotXlm)} XLM  bid paid ${fmt7(f.bidPaid)} PUSD  ` +
      `realised profit ${usd(f.realised)} (${fmt7(f.realised)})  mirror at k=${f.mirror.k}: ${usd(f.mirror.profit)} (${fmt7(f.mirror.profit)})  ` +
      `network fee ${fmt7(f.networkFee)} XLM`,
  );
}

export function fmtTokens(t: Record<string, bigint>, st: Deployment): string {
  return Object.entries(t)
    .map(([a, v]) => `${fmt7(v)} ${a === st.assets.xlm!.sac ? "XLM b" : a === st.assets.pusd!.sac ? "PUSD d" : Address.fromString(a).toString().slice(0, 6)}`)
    .join(", ");
}
