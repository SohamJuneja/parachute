import assert from "node:assert/strict";
import { test } from "node:test";
import { heartbeatMemo, MEMO_TEXT_MAX_BYTES, parseHeartbeat } from "./heartbeat.ts";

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
