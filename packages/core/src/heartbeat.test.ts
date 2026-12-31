import assert from "node:assert/strict";
import { test } from "node:test";
import { HEARTBEAT_STALE_S, heartbeatMemo, keeperLabel, keepersLine, MEMO_TEXT_MAX_BYTES, parseHeartbeat, publicKeepers } from "./heartbeat.ts";

test("heartbeat memo round-trips and fits a text memo", () => {
  for (const n of [0, 7, 1234, 99_999_999]) {
    const m = heartbeatMemo(n);
    assert.ok(Buffer.byteLength(m) <= MEMO_TEXT_MAX_BYTES, m);
    assert.equal(parseHeartbeat(m), n);
  }
  assert.equal(heartbeatMemo(3), "parachute: watching 3");
  assert.throws(() => heartbeatMemo(999_999_999)); // 29 bytes
  assert.throws(() => heartbeatMemo(-1));
});

test("other memos are not heartbeats", () => {
  for (const m of [undefined, null, "", "hello", "parachute: watching ", "parachute: watching 3x", "Parachute: watching 3"]) {
    assert.equal(parseHeartbeat(m), undefined, String(m));
  }
});

test("public keepers: list, legacy shape, labels", () => {
  const a = "GC7UIFAB4XF5YXACM25VIFSXTUBGWZ64PHQVVL5DHQEEDDLPJ7MHMCTD";
  const b = "GCGSAFWZ5N62GIIHIHICZQO663LPRSXDPMXAMN2KS4ONMXUYPIBWUTZY";
  const list = publicKeepers({ keepers: [{ name: "Italy North", keeper: a }, { name: "Malaysia West", keeper: b }] });
  assert.equal(list.length, 2);
  assert.equal(keeperLabel(list, b), "public keeper Malaysia West");
  assert.equal(keeperLabel(list, "GBBB"), undefined);
  assert.deepEqual(publicKeepers({ keeper: a }), [{ name: "public keeper", keeper: a, host: undefined }]);
  assert.deepEqual(publicKeepers({}), []);
  assert.throws(() => publicKeepers({ keepers: [{ name: "x", keeper: "nope" }] }));
  assert.throws(() => publicKeepers({ keepers: [{ name: "x", keeper: a }, { name: "y", keeper: a }] }));
});

test("keepers line: all online, one offline, none online, waiting", () => {
  const now = 1_000_000_000;
  const at = (s: number) => now - s * 1000;
  assert.deepEqual(keepersLine([{ name: "A", at: at(34), watching: 3 }, { name: "B", at: at(70), watching: 4 }], now), {
    tone: "ok",
    text: "2 keepers watching 4 loans (mostly demo and test loans), heartbeats 34s and 1m ago",
  });
  assert.deepEqual(keepersLine([{ name: "A", at: at(34), watching: 1 }, { name: "B", at: at(HEARTBEAT_STALE_S + 1), watching: 9 }], now), {
    tone: "warn",
    text: "1 of 2 keepers watching 1 loan (on testnet), heartbeat 34s ago (B offline)",
  });
  assert.equal(keepersLine([{ name: "A", error: "Horizon HTTP 500" }, { name: "B", at: at(7_300) }], now).tone, "bad");
  assert.equal(keepersLine([{ name: "A", error: "Horizon HTTP 500" }, { name: "B", at: at(7_300) }], now).text, "Public keepers: offline (A Horizon HTTP 500; B last heartbeat 2h ago)");
  assert.equal(keepersLine([{ name: "A", at: at(5), watching: 0 }], now).text, "1 keeper watching 0 loans, heartbeat 5s ago");
  assert.equal(keepersLine([null, { name: "B", at: at(5) }], now).tone, "wait");
});
