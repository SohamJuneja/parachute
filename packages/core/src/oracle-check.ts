// The oracle check: a Blend pool's own oracle price next to the median of
// Stellar's listed oracle providers. A warning only. Rescues keep following the
// pool's oracle on purpose: it is the price Blend liquidates on, so a rescue at
// any other price would come too early or too late.
//
// Why: SDF's DeFi security standards say "Trust no single price feed for
// liquidation decisions if you can avoid it"
// (https://stellar.org/blog/ecosystem/stellar-defi-security-standards-and-best-practices).
//
// Addresses: https://developers.stellar.org/docs/data/oracles/oracle-providers,
// read 2026-12-30. Per provider:
// - Reflector: SEP-40 (sep-0040.md in stellar/stellar-protocol). The "External
//   CEXs & DEXs" contract, base USD, a new price every resolution() = 300 s. Not
//   its "Stellar Mainnet DEX" contract: that one is quoted in USDC, not USD, and
//   counting Reflector twice would let one provider carry the median.
// - RedStone: SEP-40 on mainnet, keyed by Stellar asset. The page lists no
//   SEP-40 contract on testnet, only the multi-feed adapter:
//   read_price_data_for_feed(feed_id), 8 decimals, times in ms. Both refuse a
//   price written over 30 h ago (DATA_STALENESS in redstone-oracles-monorepo
//   packages/stellar-connector/deployments/stellarMultiFeed/contracts/
//   redstone-adapter/src/config/mod.rs).
// - Chainlink: not SEP-40. One proxy, latest_round(data_id, decimals), answers
//   at 18 decimals. The data ids and the 24 h heartbeat are from
//   https://docs.chain.link/data-feeds/price-feeds/addresses?network=stellar
//   (its files/json/feeds-stellar-mainnet.json and feeds-stellar-testnet.json;
//   the ids are the same on both networks).
// - Pyth: a pull oracle. The contract verifies signed updates and stores no
//   price, and the updates need a subscription, so there is nothing to read.
//
// Every read is a simulation: no key, no fee.

import { Asset, Networks, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { type Chain, nativeSac, sv, view } from "./chain.ts";
import type { Deployment } from "./deployment.ts";
import { describeError } from "./errors.ts";

/** Every price below is in USD with this many decimals (Reflector's own scale). */
export const CHECK_DECIMALS = 14;
/** "more than 5% off the median", in basis points. */
export const DISAGREE_BPS = 500n;
/** With fewer fresh providers there is nothing to cross-check against, so no verdict. */
export const MIN_FRESH = 2;

export type CheckSymbol = "XLM" | "USDC";
export type ProviderName = "Reflector" | "RedStone" | "Chainlink" | "Pyth";

/** A pool to check: which of its reserves are XLM and USDC (or stand in for it). */
export type OraclePool = {
  name: string;
  pool: string;
  assets: { symbol: CheckSymbol; code: string; sac: string }[];
  /** set when the pool's oracle is a test oracle, so a disagreement is expected: why, as a sentence */
  expected?: string;
  /** with `expected`: what to tell someone who starts watching a loan there */
  watchNote?: string;
};

export type ProviderPrice = {
  provider: ProviderName;
  contract: string;
  /** null when there is no price to read (then `note` says why) */
  price: bigint | null;
  /** seconds between the price's own time and the latest ledger's close */
  ageS: number | null;
  /** counted in the median: the price is no older than the provider's maxAgeS */
  fresh: boolean;
  note?: string;
};

export type AssetCheck = {
  symbol: CheckSymbol;
  /** the pool's asset code: PUSD stands in for USDC on the demo pool */
  code: string;
  /** null when the pool's oracle has no price for it */
  poolPrice: bigint | null;
  poolAgeS: number | null;
  providers: ProviderPrice[];
  /** median of the fresh prices; null under MIN_FRESH of them */
  median: bigint | null;
  freshCount: number;
  /** (pool - median) / median in percent, signed; null when either is missing */
  deviationPct: number | null;
  /** more than DISAGREE_BPS off the median; null: cannot say */
  disagrees: boolean | null;
};

export type OracleCheck = {
  name: string;
  pool: string;
  oracle: string;
  /** the ledger close the ages are measured against, unix seconds */
  at: number;
  assets: AssetCheck[];
  /**
   * "disagree": an asset is more than 5% off. "agree": every asset was compared
   * and none is. "unknown": none is off, but not every asset could be compared.
   */
  verdict: "agree" | "disagree" | "unknown";
  /** the asset furthest from its median, when any was compared */
  worst: AssetCheck | null;
  expected?: string;
};

// ---------- the providers ----------

type RawPrice = { price: bigint; decimals: number; timeS: number };
type Provider = {
  name: ProviderName;
  contract: string;
  /** a price older than this is left out of the median */
  maxAgeS: number;
  /** null result: the provider answered that it has no price */
  read: ((c: Chain, s: CheckSymbol) => Promise<RawPrice | null>) | null;
  /** why there is nothing to read, when `read` is null */
  note?: string;
};

type Sep40Price = { price: bigint; timestamp: bigint } | null | undefined;

/** SEP-40's Asset enum. */
export const sep40Asset = {
  stellar: (contract: string): xdr.ScVal => sv.vec([xdr.ScVal.scvSymbol("Stellar"), sv.addr(contract)]),
  other: (symbol: string): xdr.ScVal => sv.vec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(symbol)]),
};

async function sep40(c: Chain, contract: string, asset: xdr.ScVal): Promise<RawPrice | null> {
  const [p, decimals] = await Promise.all([view<Sep40Price>(c, contract, "lastprice", [asset]), view<number>(c, contract, "decimals")]);
  return p ? { price: BigInt(p.price), decimals: Number(decimals), timeS: Number(p.timestamp) } : null;
}

/** Circle's USDC on mainnet (https://developers.circle.com/stablecoins/usdc-contract-addresses). */
const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
export const mainnetUsdc = (): string => new Asset("USDC", USDC_ISSUER).contractId(Networks.PUBLIC);

const HOUR_S = 3_600;
const CHAINLINK_ID: Record<CheckSymbol, string> = { XLM: "017be2f55a000332", USDC: "01a80ff216000332" };

const reflector = (contract: string): Provider => ({
  name: "Reflector",
  contract,
  maxAgeS: 900, // three 300 s ticks
  read: (c, s) => sep40(c, contract, sep40Asset.other(s)),
});
const redstoneSep40 = (contract: string): Provider => ({
  name: "RedStone",
  contract,
  maxAgeS: 30 * HOUR_S,
  read: (c, s) => sep40(c, contract, sep40Asset.stellar(s === "XLM" ? nativeSac(c) : mainnetUsdc())),
});
const redstoneAdapter = (contract: string): Provider => ({
  name: "RedStone",
  contract,
  maxAgeS: 30 * HOUR_S,
  read: async (c, s) => {
    const r = await view<{ price: bigint; package_timestamp: bigint }>(c, contract, "read_price_data_for_feed", [sv.str(s)]);
    return { price: BigInt(r.price), decimals: 8, timeS: Math.floor(Number(r.package_timestamp) / 1000) };
  },
});
const chainlink = (contract: string): Provider => ({
  name: "Chainlink",
  contract,
  maxAgeS: 25 * HOUR_S, // the 24 h heartbeat, and an hour for it to land
  read: async (c, s) => {
    const id = Buffer.from(CHAINLINK_ID[s].padEnd(64, "0"), "hex");
    const r = await view<{ answer: bigint; timestamp: bigint }>(c, contract, "latest_round", [sv.bytes(id), sv.u32(18)]);
    return { price: BigInt(r.answer), decimals: 18, timeS: Number(r.timestamp) };
  },
});
const pyth = (contract: string): Provider => ({
  name: "Pyth",
  contract,
  maxAgeS: 0,
  read: null,
  note: "pull oracle: the contract verifies signed updates and stores no price, and the updates need a subscription",
});

const PROVIDERS: Record<string, Provider[]> = {
  [Networks.TESTNET]: [
    reflector("CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63"),
    redstoneAdapter("CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3"),
    chainlink("CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4"),
    pyth("CAYFT5JE3UQTKT4Q6ZOZK4FXVYVT6RE3MFC7STA4UB6WAEGBT65MRU52"),
  ],
  [Networks.PUBLIC]: [
    reflector("CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN"),
    redstoneSep40("CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF"),
    chainlink("CDQBHEUGLDHMSUHG4IH33RJBUTMNCZOT4JIAQR4WZFRDZW6DR6S32ZLZ"),
    pyth("CACZ3GBAKUPIAFRILUFO27J5RUH5GJ2VSJ46LP6GJYSKGDRTQ5MS3HCH"),
  ],
};

// ---------- the math ----------

/** `price` with `decimals` decimals, at CHECK_DECIMALS, rounded down. */
export function toCheckScale(price: bigint, decimals: number): bigint {
  const d = CHECK_DECIMALS - decimals;
  return d >= 0 ? price * 10n ** BigInt(d) : price / 10n ** BigInt(-d);
}

/** The middle price; the mean of the two middle ones for an even count; null for none. */
export function medianPrice(prices: readonly bigint[]): bigint | null {
  if (!prices.length) return null;
  const s = [...prices].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2n;
}

/** One asset's median, deviation and verdict, from what was read. */
export function judge(a: Pick<AssetCheck, "symbol" | "code" | "poolPrice" | "poolAgeS" | "providers">): AssetCheck {
  const fresh = a.providers.flatMap((p) => (p.fresh && p.price !== null ? [p.price] : []));
  const median = fresh.length >= MIN_FRESH ? medianPrice(fresh) : null;
  const base = { ...a, median, freshCount: fresh.length };
  if (median === null || median <= 0n || a.poolPrice === null) return { ...base, deviationPct: null, disagrees: null };
  const diff = a.poolPrice - median;
  return { ...base, deviationPct: Number((diff * 1_000_000n) / median) / 10_000, disagrees: (diff < 0n ? -diff : diff) * 10_000n > DISAGREE_BPS * median };
}

// ---------- the check ----------

/**
 * Reads the pool's price and every provider's for each asset, and compares. A
 * provider that fails or is stale is reported and left out of the median; only
 * a failure to read the pool or its oracle throws.
 */
export async function oracleCheck(c: Chain, pool: OraclePool): Promise<OracleCheck> {
  const providers = PROVIDERS[c.passphrase];
  if (!providers) throw new Error(`oracle check: no provider addresses for the network "${c.passphrase}"`);
  const [{ oracle }, ledger] = await Promise.all([view<{ oracle: string }>(c, pool.pool, "get_config"), c.server.getLatestLedger()]);
  const at = Number(ledger.closeTime);
  // A price can land in the ledger after the one read above: that is age 0, not a negative age.
  const age = (timeS: number) => Math.max(0, at - timeS);

  const one = async (p: Provider, s: CheckSymbol): Promise<ProviderPrice> => {
    const none: ProviderPrice = { provider: p.name, contract: p.contract, price: null, ageS: null, fresh: false };
    if (!p.read) return { ...none, note: p.note };
    try {
      const r = await p.read(c, s);
      if (!r || r.price <= 0n) return { ...none, note: `no ${s} price` };
      const ageS = age(r.timeS);
      const got = { ...none, price: toCheckScale(r.price, r.decimals), ageS };
      return ageS <= p.maxAgeS ? { ...got, fresh: true } : { ...got, note: `stale: older than ${fmtAge(p.maxAgeS)}` };
    } catch (e) {
      return { ...none, note: `not read: ${describeError(e).slice(0, 160)}` };
    }
  };

  const assets = await Promise.all(
    pool.assets.map(async (a) => {
      const [own, prices] = await Promise.all([sep40(c, oracle, sep40Asset.stellar(a.sac)), Promise.all(providers.map((p) => one(p, a.symbol)))]);
      return judge({ symbol: a.symbol, code: a.code, poolPrice: own && toCheckScale(own.price, own.decimals), poolAgeS: own && age(own.timeS), providers: prices });
    }),
  );
  const compared = assets.filter((a) => a.deviationPct !== null).sort((x, y) => Math.abs(y.deviationPct!) - Math.abs(x.deviationPct!));
  const verdict = assets.some((a) => a.disagrees) ? "disagree" : assets.length > 0 && assets.every((a) => a.disagrees === false) ? "agree" : "unknown";
  return { name: pool.name, pool: pool.pool, oracle, at, assets, verdict, worst: compared[0] ?? null, ...(pool.expected ? { expected: pool.expected } : {}) };
}

// ---------- the pools Parachute watches ----------

export const DEMO_ORACLE_NOTE = "This is expected on the demo pool: its oracle is a demo oracle, set by hand and crashed on purpose, so it does not follow the market.";
export const TESTNET_V2_NOTE = "This is expected on Blend's TestnetV2 pool: its oracle is a mock with prices set by hand, so it does not follow the market.";

const watchNote = (whose: string) => `${whose} oracle is set by hand, so the comparison with the market will always disagree there: you get that warning once, not again.`;
export const DEMO_WATCH_NOTE = watchNote("The demo pool's");
export const TESTNET_V2_WATCH_NOTE = watchNote("Blend's TestnetV2 pool's");

/**
 * How to show a check. "expected": it disagrees, but the pool's oracle is a
 * test oracle, so it is no risk to anyone and must not look like one.
 */
export function checkTone(r: Pick<OracleCheck, "verdict" | "expected">): "agree" | "expected" | "warning" | "unknown" {
  return r.verdict === "disagree" ? (r.expected ? "expected" : "warning") : r.verdict;
}

/** The pool of a deployment view (poolViews, ozStack), with the plain label its test oracle needs. */
export function oraclePoolOf(st: Deployment): OraclePool {
  const pool = st.contracts.pool!;
  const blend = pool === st.blendTestnetPool?.pool;
  return {
    name: blend ? "Blend TestnetV2" : "demo pool",
    pool,
    assets: [
      { symbol: "XLM", code: "XLM", sac: st.assets.xlm!.sac },
      { symbol: "USDC", code: st.assets.pusd!.code, sac: st.assets.pusd!.sac },
    ],
    expected: blend ? TESTNET_V2_NOTE : DEMO_ORACLE_NOTE,
    watchNote: blend ? TESTNET_V2_WATCH_NOTE : DEMO_WATCH_NOTE,
  };
}

// ---------- text ----------

/** "$0.1061": four decimals, more for a price under a tenth of a cent. */
export function fmtUsd(price: bigint): string {
  const n = Number(price) / 10 ** CHECK_DECIMALS;
  return `$${n > 0 && n < 0.001 ? n.toPrecision(3) : n.toFixed(4)}`;
}
export function fmtAge(s: number): string {
  if (s < 120) return `${s} s`;
  if (s < 7_200) return `${Math.floor(s / 60)} min`;
  return `${Math.floor(s / 3_600)} h`;
}
/** "183%", "7.2%": the size, without a sign. */
export function fmtDeviation(pct: number): string {
  const a = Math.abs(pct);
  return `${a >= 10 ? a.toFixed(0) : a.toFixed(1)}%`;
}
/** "Reflector, RedStone and Chainlink": the providers behind an asset's median. */
export function freshNames(a: AssetCheck): string {
  const n = a.providers.filter((p) => p.fresh).map((p) => p.provider);
  return n.length < 2 ? (n[0] ?? "no provider") : `${n.slice(0, -1).join(", ")} and ${n.at(-1)}`;
}
/** "XLM is $0.3000 on the pool's oracle; the median of Reflector, RedStone and Chainlink is $0.1061." */
export function assetLine(a: AssetCheck): string {
  if (a.poolPrice === null) return `The pool's oracle has no price for ${a.code}.`;
  const own = `${a.code} is ${fmtUsd(a.poolPrice)} on the pool's oracle`;
  if (a.median === null) return `${own}; ${a.freshCount === 0 ? "no provider" : "only one provider"} had a fresh price, so there is nothing to compare it with.`;
  return `${own}; the median of ${freshNames(a)}${a.code === a.symbol ? "" : ` for ${a.symbol}`} is ${fmtUsd(a.median)}.`;
}
