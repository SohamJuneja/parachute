// node --test packages/core/src/oracle-check.test.ts
// The oracle check against a fake chain: contracts that answer the same calls,
// with the same return shapes, as the live ones did on 2026-12-30 (Reflector and
// RedStone SEP-40, RedStone's adapter, Chainlink's proxy, a Blend pool).

import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Networks, nativeToScVal, type Transaction, scValToNative, xdr } from "@stellar/stellar-sdk";
import testnetJson from "../../../deployments/testnet.json" with { type: "json" };
import { type Chain, nativeSac, sv } from "./chain.ts";
import { mergeDeployment, type StaticDeployment } from "./deployment.ts";
import { cid, FakeLedger } from "./fake-chain.ts";
import { poolViews } from "./keeper-run.ts";
import { assetLine, checkTone, DEMO_ORACLE_NOTE, DEMO_WATCH_NOTE, fmtAge, fmtDeviation, fmtUsd, judge, mainnetUsdc, medianPrice, oracleCheck, type OraclePool, oraclePoolOf, type ProviderPrice, TESTNET_V2_NOTE, TESTNET_V2_WATCH_NOTE, toCheckScale } from "./oracle-check.ts";

const NOW = 1_798_664_616;
const POOL = cid(1);
const ORACLE = cid(2);
const XLM = cid(3);
const PUSD = cid(4);

const T = {
  reflector: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
  redstone: "CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3",
  chainlink: "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4",
  pyth: "CAYFT5JE3UQTKT4Q6ZOZK4FXVYVT6RE3MFC7STA4UB6WAEGBT65MRU52",
};
const M = {
  reflector: "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN",
  redstone: "CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF",
  chainlink: "CDQBHEUGLDHMSUHG4IH33RJBUTMNCZOT4JIAQR4WZFRDZW6DR6S32ZLZ",
};

const i128 = (v: bigint) => sv.i128(v);
const u64 = (v: number) => nativeToScVal(v, { type: "u64" });
const priceData = (price: bigint, at: number) => sv.struct({ price: i128(price), timestamp: u64(at) });
/** The key a call is answered by: contract, method, and the arguments that pick a price. */
const callKey = (contract: string, method: string, ...args: string[]) => [contract, method, ...args].join("|");
type Answers = Map<string, xdr.ScVal | Error>;

/** A chain that answers contract calls from `answers`; a call with no answer fails like a host error. */
function chain(answers: Answers, passphrase: string = Networks.TESTNET): { c: Chain; calls: string[] } {
  const calls: string[] = [];
  const ledger = new FakeLedger(1000, {
    simulate: (_kind, _keys, tx: Transaction) => {
      const op = tx.operations[0] as unknown as { func: { value: xdr.InvokeContractArgs } };
      const f = op.func.value;
      const args = f.args.map((a) => {
        const v = scValToNative(a) as unknown;
        if (v instanceof Uint8Array) return Buffer.from(v).toString("hex").slice(0, 16);
        return Array.isArray(v) ? v.join(":") : String(v);
      });
      const k = callKey(Address.fromScAddress(f.contractAddress).toString(), String(f.functionName), ...args);
      calls.push(k);
      const a = answers.get(k);
      if (!a || a instanceof Error) return { id: "1", latestLedger: 1000, events: [], _parsed: true, error: a?.message ?? `HostError: no answer for ${k}` };
      return { id: "1", latestLedger: 1000, events: [], _parsed: true, transactionData: {}, minResourceFee: "0", result: { auth: [], retval: a } };
    },
  });
  ledger.closeTime = NOW;
  return { c: { ...ledger.chain(), passphrase }, calls };
}

const pool: OraclePool = {
  name: "test pool",
  pool: POOL,
  assets: [
    { symbol: "XLM", code: "XLM", sac: XLM },
    { symbol: "USDC", code: "PUSD", sac: PUSD },
  ],
};

/** The testnet providers' answers of 2026-12-30, and a pool oracle with 7 decimals. */
function testnet(o: { xlm?: bigint; pusd?: bigint } = {}): Answers {
  const chainlinkRound = (answer: bigint, at: number) => sv.struct({ answer: nativeToScVal(answer, { type: "i256" }), round_id: u64(4894), timestamp: u64(at) });
  const redstone = (price: bigint, at: number) => sv.struct({ price: nativeToScVal(price, { type: "u256" }), package_timestamp: u64(at * 1000), write_timestamp: u64(at * 1000 + 7000) });
  return new Map<string, xdr.ScVal | Error>([
    [callKey(POOL, "get_config"), sv.struct({ oracle: sv.addr(ORACLE), status: sv.u32(0) })],
    [callKey(ORACLE, "decimals"), sv.u32(7)],
    [callKey(ORACLE, "lastprice", `Stellar:${XLM}`), priceData(o.xlm ?? 1_060_000n, NOW - 60)],
    [callKey(ORACLE, "lastprice", `Stellar:${PUSD}`), priceData(o.pusd ?? 10_000_000n, NOW - 60)],
    [callKey(T.reflector, "decimals"), sv.u32(14)],
    [callKey(T.reflector, "lastprice", "Other:XLM"), priceData(10_606_575_331_591n, NOW - 216)],
    [callKey(T.reflector, "lastprice", "Other:USDC"), priceData(99_995_726_350_449n, NOW - 216)],
    [callKey(T.redstone, "read_price_data_for_feed", "XLM"), redstone(10_614_811n, NOW - 1916)],
    [callKey(T.redstone, "read_price_data_for_feed", "USDC"), redstone(99_987_411n, NOW - 14_546)],
    [callKey(T.chainlink, "latest_round", "017be2f55a000332", "18"), chainlinkRound(106_196_103_883_034_300n, NOW - 3067)],
    [callKey(T.chainlink, "latest_round", "01a80ff216000332", "18"), chainlinkRound(999_796_527_172_238_300n, NOW - 4072)],
  ]);
}

test("oracleCheck: every provider's price and age, their median, and agreement within 5%", async () => {
  const { c } = chain(testnet());
  const r = await oracleCheck(c, pool);
  assert.equal(r.oracle, ORACLE);
  assert.equal(r.at, NOW);
  const [xlm, usdc] = r.assets;
  assert.deepEqual(
    xlm!.providers.map((p) => [p.provider, p.price, p.ageS, p.fresh]),
    [
      ["Reflector", 10_606_575_331_591n, 216, true],
      ["RedStone", 10_614_811_000_000n, 1916, true],
      ["Chainlink", 10_619_610_388_303n, 3067, true],
      ["Pyth", null, null, false],
    ],
  );
  assert.equal(xlm!.median, 10_614_811_000_000n, "RedStone's is the middle one");
  assert.equal(xlm!.poolPrice, 10_600_000_000_000n);
  assert.equal(xlm!.poolAgeS, 60);
  assert.ok(Math.abs(xlm!.deviationPct! - -0.1395) < 0.0002, `${xlm!.deviationPct}`);
  assert.equal(usdc!.median, 99_987_411_000_000n);
  assert.equal(r.verdict, "agree");
  assert.match(xlm!.providers[3]!.note!, /pull oracle/);
  assert.equal(xlm!.providers[3]!.contract, T.pyth);
  assert.equal(assetLine(usdc!), "PUSD is $1.0000 on the pool's oracle; the median of Reflector, RedStone and Chainlink for USDC is $0.9999.");
});

test("a pool price far off the median disagrees, up or down; the worst asset leads", async () => {
  const up = await oracleCheck(chain(testnet({ xlm: 3_000_000n })).c, pool);
  assert.equal(up.verdict, "disagree");
  assert.equal(up.worst!.symbol, "XLM");
  assert.equal(fmtDeviation(up.worst!.deviationPct!), "183%");
  assert.equal(assetLine(up.worst!), "XLM is $0.3000 on the pool's oracle; the median of Reflector, RedStone and Chainlink is $0.1061.");
  const down = await oracleCheck(chain(testnet({ xlm: 530_000n })).c, pool);
  assert.equal(down.verdict, "disagree");
  assert.equal(fmtDeviation(down.worst!.deviationPct!), "50%");
  const usdc = await oracleCheck(chain(testnet({ pusd: 9_000_000n })).c, pool);
  assert.equal(usdc.verdict, "disagree", "a stablecoin off its peg on the pool's oracle counts too");
  assert.equal(usdc.worst!.code, "PUSD");
});

test("one manipulated provider does not move the median (YieldBlox: one market pushed about 100x)", async () => {
  const a = testnet();
  a.set(callKey(T.reflector, "lastprice", "Other:XLM"), priceData(1_060_657_533_159_100n, NOW - 100));
  a.set(callKey(ORACLE, "lastprice", `Stellar:${XLM}`), priceData(106_065_753n, NOW - 100));
  const r = await oracleCheck(chain(a).c, pool);
  assert.equal(r.worst!.median, 10_619_610_388_303n);
  assert.equal(r.verdict, "disagree", "the pool followed the manipulated feed");
  assert.equal(fmtDeviation(r.worst!.deviationPct!), "9888%");
});

test("a stale, failing or empty provider is reported and left out; under two fresh ones there is no verdict", async () => {
  const a = testnet();
  a.set(callKey(T.reflector, "lastprice", "Other:XLM"), priceData(50_000_000_000_000n, NOW - 901));
  const stale = (await oracleCheck(chain(a).c, pool)).assets[0]!;
  assert.equal(stale.providers[0]!.fresh, false);
  assert.equal(stale.providers[0]!.ageS, 901, "still shown with its age");
  assert.equal(stale.providers[0]!.note, "stale: older than 15 min");
  assert.equal(stale.freshCount, 2);
  assert.equal(stale.median, (10_614_811_000_000n + 10_619_610_388_303n) / 2n, "the mean of the two left");
  assert.equal(stale.disagrees, false);

  a.set(callKey(T.redstone, "read_price_data_for_feed", "XLM"), new Error("HostError: Error(Contract, #1060)"));
  const r = await oracleCheck(chain(a).c, pool);
  const one = r.assets[0]!;
  assert.match(one.providers[1]!.note!, /^not read: .*1060/);
  assert.doesNotMatch(one.providers[1]!.note!, /\[object Object\]/);
  assert.equal(one.median, null);
  assert.equal(one.disagrees, null);
  assert.equal(r.verdict, "unknown", "USDC agrees, XLM cannot be compared");
  assert.match(assetLine(one), /only one provider had a fresh price/);

  a.set(callKey(T.reflector, "lastprice", "Other:XLM"), xdr.ScVal.scvVoid());
  assert.equal((await oracleCheck(chain(a).c, pool)).assets[0]!.providers[0]!.note, "no XLM price");
  // What can be compared still warns while another asset cannot.
  a.set(callKey(ORACLE, "lastprice", `Stellar:${PUSD}`), priceData(8_000_000n, NOW));
  assert.equal((await oracleCheck(chain(a).c, pool)).verdict, "disagree");
});

test("a pool with no price for an asset is unknown; a pool that cannot be read throws", async () => {
  const a = testnet();
  a.set(callKey(ORACLE, "lastprice", `Stellar:${XLM}`), xdr.ScVal.scvVoid());
  const r = await oracleCheck(chain(a).c, pool);
  assert.equal(r.assets[0]!.poolPrice, null);
  assert.equal(r.assets[0]!.poolAgeS, null);
  assert.equal(r.verdict, "unknown");
  assert.match(assetLine(r.assets[0]!), /no price for XLM/);
  a.delete(callKey(POOL, "get_config"));
  await assert.rejects(oracleCheck(chain(a).c, pool), /get_config/);
  await assert.rejects(oracleCheck(chain(testnet(), "Some Other Network").c, pool), /no provider addresses for the network/);
});

test("mainnet: RedStone through SEP-40 by Stellar asset, Reflector by symbol, the mainnet contracts only", async () => {
  const { c: probe } = chain(new Map(), Networks.PUBLIC);
  const xlm = nativeSac(probe);
  assert.equal(xlm, "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA");
  assert.equal(mainnetUsdc(), "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75");
  const a: Answers = new Map([
    [callKey(POOL, "get_config"), sv.struct({ oracle: sv.addr(ORACLE) })],
    [callKey(ORACLE, "decimals"), sv.u32(7)],
    [callKey(ORACLE, "lastprice", `Stellar:${xlm}`), priceData(1_060_657n, NOW - 216)],
    [callKey(M.reflector, "decimals"), sv.u32(14)],
    [callKey(M.reflector, "lastprice", "Other:XLM"), priceData(10_606_575_331_591n, NOW - 216)],
    [callKey(M.redstone, "decimals"), sv.u32(8)],
    [callKey(M.redstone, "lastprice", `Stellar:${xlm}`), priceData(10_614_305n, NOW - 186)],
  ]);
  const { c, calls } = chain(a, Networks.PUBLIC);
  const r = await oracleCheck(c, { name: "m", pool: POOL, assets: [{ symbol: "XLM", code: "XLM", sac: xlm }] });
  assert.equal(r.assets[0]!.freshCount, 2, "Chainlink has no answer here");
  assert.equal(r.verdict, "agree");
  const contracts = new Set(calls.map((k) => k.split("|")[0]!));
  for (const t of Object.values(T)) assert.ok(!contracts.has(t), `asked the testnet contract ${t}`);
  assert.ok(contracts.has(M.chainlink));
});

const fresh = (price: bigint, provider: ProviderPrice["provider"] = "Reflector"): ProviderPrice => ({ provider, contract: cid(9), price, ageS: 1, fresh: true });
const at = (poolPrice: bigint) => judge({ symbol: "XLM", code: "XLM", poolPrice, poolAgeS: 0, providers: [fresh(100_000n), fresh(100_000n, "RedStone")] });

test("the 5% line: exactly 5% off agrees, one step past it does not", () => {
  assert.equal(at(105_000n).disagrees, false);
  assert.equal(at(105_001n).disagrees, true);
  assert.equal(at(95_000n).disagrees, false);
  assert.equal(at(94_999n).disagrees, true);
  assert.equal(at(100_000n).deviationPct, 0);
});

test("checkTone: a disagreement is calm on a test oracle and a warning on any other pool", () => {
  assert.equal(checkTone({ verdict: "disagree", expected: DEMO_ORACLE_NOTE }), "expected");
  assert.equal(checkTone({ verdict: "disagree" }), "warning");
  assert.equal(checkTone({ verdict: "agree", expected: DEMO_ORACLE_NOTE }), "agree");
  assert.equal(checkTone({ verdict: "unknown" }), "unknown");
});

test("median, scale and text", () => {
  assert.equal(medianPrice([]), null);
  assert.equal(medianPrice([3n, 1n, 2n]), 2n);
  assert.equal(medianPrice([4n, 1n, 2n, 100n]), 3n);
  assert.equal(toCheckScale(3_000_000n, 7), 30_000_000_000_000n);
  assert.equal(toCheckScale(106_196_103_883_034_399n, 18), 10_619_610_388_303n);
  assert.equal(fmtUsd(30_000_000_000_000n), "$0.3000");
  assert.equal(fmtUsd(12_345_000_000n), "$0.000123");
  assert.equal(fmtAge(90), "90 s");
  assert.equal(fmtAge(7_199), "119 min");
  assert.equal(fmtAge(14_546), "4 h");
  assert.equal(fmtDeviation(-7.249), "7.2%");
});

test("oraclePoolOf: the watched pools, each with its test-oracle label", () => {
  const views = poolViews(mergeDeployment(testnetJson as unknown as StaticDeployment));
  const [demo, blend] = views.map((v) => oraclePoolOf(v.st));
  assert.equal(demo!.pool, testnetJson.contracts.pool);
  assert.equal(demo!.expected, DEMO_ORACLE_NOTE);
  assert.match(DEMO_ORACLE_NOTE, /crashed on purpose/);
  assert.equal(demo!.assets[1]!.code, "PUSD");
  assert.equal(blend!.pool, testnetJson.blendTestnetPool.pool);
  assert.equal(blend!.expected, TESTNET_V2_NOTE);
  assert.equal(blend!.assets[1]!.code, "USDC");
  assert.deepEqual([demo!.watchNote, blend!.watchNote], [DEMO_WATCH_NOTE, TESTNET_V2_WATCH_NOTE]);
  assert.deepEqual(views.map((v) => v.name), [demo!.name, blend!.name], "the names the alerts use");
});
