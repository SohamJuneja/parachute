// npm test: the "Why this matters" numbers come from the research CSV, not by hand.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { liquidationStats } from "./liquidation-stats.ts";

test("research stats: the CSV gives research/README.md's numbers", () => {
  const s = liquidationStats(readFileSync(new URL("../../../research/blend_mainnet_liquidations.csv", import.meta.url), "utf8"));
  // research/README.md "Results: user liquidation fills (type 0)".
  assert.deepEqual(s.all, { fills: 449, auctions: 331, first: "2025-05-15", last: "2026-12-20", medianK: 182, atOrPast200: 86, shareAtOrPast200: "19.2" });
  assert.deepEqual(s.window, { fills: 53, auctions: 37, first: "2026-02-22", last: "2026-02-24", medianK: 218, atOrPast200: 33, shareAtOrPast200: "62.3" });
});
