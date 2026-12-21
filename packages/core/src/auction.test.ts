// node --test: the mirror must reproduce the round 2a table, computed then from
// a live `new_auction(0, twin, [PUSD], [XLM], 50)` simulation at XLM $0.225.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AuctionData, firstProfitable, type Market, modifiers, quoteFill, scaleAuction, usd } from "./auction.ts";

const XLM = "XLM";
const PUSD = "PUSD";
// Inputs read from chain in round 2a (ledger 6304345).
const auction: AuctionData = { lot: { [XLM]: 43_462_760_000n }, bid: { [PUSD]: 8_549_999_899n }, block: 6_304_346 };
const market: Market = {
  bRate: { [XLM]: 1_000_000_000_000n },
  dRate: { [PUSD]: 1_000_005_977_316n },
  price: { [XLM]: 2_250_000n, [PUSD]: 10_000_000n },
};

test("modifiers follow auction.rs:209-226", () => {
  assert.deepEqual(modifiers(0), { lot: 0n, bid: 10_000_000n });
  assert.deepEqual(modifiers(1), { lot: 50_000n, bid: 10_000_000n });
  assert.deepEqual(modifiers(200), { lot: 10_000_000n, bid: 10_000_000n });
  assert.deepEqual(modifiers(201), { lot: 10_000_000n, bid: 9_950_000n });
  assert.deepEqual(modifiers(399), { lot: 10_000_000n, bid: 50_000n });
  assert.deepEqual(modifiers(400), { lot: 10_000_000n, bid: 0n });
  assert.throws(() => modifiers(-1));
});

test("bid rounds up, lot rounds down", () => {
  // 3 * 0.5% = 0.015: lot floor(1 * 0.015) = 0 (dropped), bid at k=201 ceil(1 * 0.995) = 1
  const tiny: AuctionData = { lot: { [XLM]: 1n }, bid: { [PUSD]: 1n }, block: 0 };
  assert.deepEqual(scaleAuction(tiny, 3), { lot: {}, bid: { [PUSD]: 1n } });
  assert.deepEqual(scaleAuction(tiny, 201), { lot: { [XLM]: 1n }, bid: { [PUSD]: 1n } });
  // percent filled: 50% of 3 -> lot floor 1, bid ceil 2
  const three: AuctionData = { lot: { [XLM]: 3n }, bid: { [PUSD]: 3n }, block: 0 };
  assert.deepEqual(scaleAuction(three, 200, 50), { lot: { [XLM]: 1n }, bid: { [PUSD]: 2n } });
});

test("round 2a table, to the stroop and to the cent", () => {
  const table: [number, bigint, string][] = [
    [174, -42_215_736n, "-$4.22"],
    [175, 6_679_869n, "$0.67"],
    [176, 55_575_474n, "$5.56"],
    [180, 251_157_894n, "$25.12"],
    [190, 740_113_944n, "$74.01"],
    [200, 1_229_069_994n, "$122.91"],
    [250, 3_366_582_745n, "$336.66"],
  ];
  for (const [k, stroops, cents] of table) {
    const q = quoteFill(auction, k, market);
    assert.equal(q.profit, stroops, `k=${k}`);
    assert.equal(usd(q.profit), cents, `k=${k}`);
  }
  const q175 = quoteFill(auction, 175, market);
  assert.equal(q175.lot[XLM], 38_029_915_000n); // 3802.9915000 XLM
  assert.equal(q175.bid[PUSD], 8_549_999_899n);
  assert.equal(q175.lotUsd, 8_556_730_875n); // $855.6730875
  assert.equal(q175.bidUsd, 8_550_051_006n); // $855.0051006
});

test("first profitable offset", () => {
  assert.equal(firstProfitable(auction, market), 175);
  assert.equal(firstProfitable(auction, market, 5_000_000n), 175); // $0.50
  assert.equal(firstProfitable(auction, market, 21_954_203n), 176); // the rescue fee
});
