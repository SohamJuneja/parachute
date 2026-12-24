// npm test: decoding the guard's Config entry from its instance storage map.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, xdr } from "@stellar/stellar-sdk";
import { guardConfigFromInstance } from "./guard-config.ts";

const POOL = "CBPOY6LCH7UZSBBD7GFCDY2TZ2BI2GQ6AG6UO6YO32JVNIQNWGYMKHJA";
const ORACLE = "CAI2NVEWGOGW4DXEH4TTGBUKOKXACC5BCEPG5KB2QMTRSNYKZST6OQZJ";
const PUSD = "CBSUMJA6U3ERE3RB5LVG56ZHBAMZKP6AZD6CFVDN5DEAND65YCNIVEI2";
const DELEGATE = "CCUGRKXOHNKSTWWD6WO6O4PCQFG5EF2M2CBWFGT5H6ZJ6TMYQLV72D32";

const addr = (a: string) => Address.fromString(a).toScVal();
const field = (k: string, v: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v });
// A #[contracttype] struct is a map with its field names as symbols, sorted.
const configVal = xdr.ScVal.scvMap([field("debt_asset", addr(PUSD)), field("oracle", addr(ORACLE)), field("pool", addr(POOL)), field("rescue_delegate", addr(DELEGATE))]);
const configEntry = new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Config")]), val: configVal });

test("guard config: decoded from the instance storage map", () => {
  const other = new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("Other"), val: xdr.ScVal.scvU32(1) });
  assert.deepEqual(guardConfigFromInstance([other, configEntry]), { pool: POOL, oracle: ORACLE, debt_asset: PUSD, rescue_delegate: DELEGATE });
});

test("guard config: a missing or partial entry is an error, not undefined", () => {
  assert.throws(() => guardConfigFromInstance(null), /no Config entry/);
  assert.throws(() => guardConfigFromInstance([]), /no Config entry/);
  const partial = new xdr.ScMapEntry({ key: configEntry.key, val: xdr.ScVal.scvMap([field("pool", addr(POOL))]) });
  assert.throws(() => guardConfigFromInstance([partial]), /no oracle/);
});
