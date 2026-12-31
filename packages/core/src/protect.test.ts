// npm test: the /protect helpers that need no network (settings rules, amounts, HF math, account ids, readback).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Account, Keypair, Networks, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { blendEmissionKeys, type Chain } from "./chain.ts";
import { rescuesNeed, stressTest } from "./stress.ts";
import type { Deployment } from "./deployment.ts";
import {
  borrowFor,
  DEFAULTS,
  defaultSettings,
  deployPlan,
  fmtAmount,
  hfFrom,
  GUARD_BOUNDS,
  LIMITS,
  type LoanMarket,
  fundPlan,
  namesFor,
  openPlan,
  parseAmount,
  pausePlan,
  POOL_SUBMIT_CPU_MARGIN_PCT,
  registerPlan,
  reservePlan,
  protectAccountId,
  readback,
  repayPlan,
  reserveExcess,
  RESERVE_RESCUES,
  settingsProblems,
  suggestedReserve,
  trustlinePlan,
  withdrawPlan,
} from "./protect.ts";

const st = JSON.parse(readFileSync(new URL("../../../deployments/testnet.json", import.meta.url), "utf8")) as Deployment;
const chain = { passphrase: Networks.TESTNET } as Chain;

test("settings: the trigger range, target above trigger and at most 1.5, positive cap", () => {
  assert.deepEqual(settingsProblems({ trigger: DEFAULTS.trigger, target: DEFAULTS.target, cap: 500_0000000n }), []);
  assert.deepEqual(settingsProblems({ trigger: LIMITS.triggerMin, target: LIMITS.targetMax, cap: 1n }), []);
  assert.equal(settingsProblems({ trigger: LIMITS.triggerMin - 1n, target: DEFAULTS.target, cap: 1n }).length, 1);
  assert.equal(settingsProblems({ trigger: LIMITS.triggerMax + 1n, target: LIMITS.targetMax, cap: 1n }).length, 1);
  assert.match(settingsProblems({ trigger: 11_000_000n, target: 11_000_000n, cap: 1n }).join(" "), /above the trigger/);
  assert.match(settingsProblems({ trigger: 11_000_000n, target: LIMITS.targetMax + 1n, cap: 1n }).join(" "), /at most 1.500/);
  assert.match(settingsProblems({ trigger: 11_000_000n, target: 12_000_000n, cap: 0n }).join(" "), /Cap/);
});

test("amounts: parse and format 7-decimal fixed point", () => {
  assert.equal(parseAmount("1.05"), 10_500_000n);
  assert.equal(parseAmount(" 250 "), 2_500_000_000n);
  assert.equal(parseAmount("1,000.5"), 10_005_000_000n);
  assert.equal(parseAmount("0.0000001"), 1n);
  for (const bad of ["", "abc", "-1", "1.00000001", "1e3"]) assert.equal(parseAmount(bad), null, bad);
  assert.equal(fmtAmount(12_345_678_900_000n), "1,234,567.89");
  assert.equal(fmtAmount(19_999_999n), "2");
  assert.equal(fmtAmount(10_500_000n, 7), "1.05");
  assert.equal(fmtAmount(-2_195_300n, 4), "-0.2195");
});

test("HF math: borrowFor gives a loan at or just above the asked HF", () => {
  // Pool factors from deployments/testnet.json's setup: XLM c_factor 0.75, PUSD l_factor 0.95.
  const m: LoanMarket = { cXlm: 7_500_000n, lPusd: 9_500_000n, bRateXlm: 1_000_000_000_000n, dRatePusd: 1_000_000_000_000n, xlmPrice: 1_000_000n, pusdPrice: 10_000_000n, priceTime: 0n };
  const coll = 10_000n * 10_000_000n; // 10,000 XLM at $0.10 = $1,000
  const borrow = borrowFor(coll, DEFAULTS.openHf, m);
  assert.equal(borrow % 10_000_000n, 0n, "whole PUSD");
  const hf = hfFrom(coll, borrow, m);
  assert.ok(hf >= DEFAULTS.openHf, `hf ${hf}`);
  assert.ok(hf < DEFAULTS.openHf + 200_000n, `hf ${hf} close to the ask`);
  assert.ok(hfFrom(coll, borrow + 10_000_000n, m) < hf, "more debt, lower HF");
  assert.ok(hfFrom(coll, 0n, m) > 10n ** 15n, "no debt");
});

test("reserve: /protect suggests the first two rescues' repay plus fee, not the whole loan, and offers the rest back", () => {
  // A new loan as /protect opens it: 10,000 XLM on the demo pool at $0.30, borrowed to HF 1.25, the whole borrow in the account.
  const m: LoanMarket = { cXlm: 7_500_000n, lPusd: 9_500_000n, bRateXlm: 1_000_000_000_000n, dRatePusd: 1_000_000_000_000n, xlmPrice: 3_000_000n, pusdPrice: 10_000_000n, priceTime: 0n };
  const collateralXlm = 10_000n * 10_000_000n;
  const debtPusd = borrowFor(collateralXlm, DEFAULTS.openHf, m);
  const loan = { collateralXlm, debtPusd, market: m };
  const keep = suggestedReserve(loan);
  const need = rescuesNeed({ collateralXlm, debtPusd, ...defaultSettings(debtPusd) }, m, RESERVE_RESCUES);
  assert.equal(RESERVE_RESCUES, 2);
  assert.equal(keep % 10_000_000n, 0n, "whole PUSD");
  assert.ok(keep >= need && keep - need < 10_000_000n, `${keep} is ${need} rounded up`);
  assert.ok(keep < debtPusd / 2n, `keep ${fmtAmount(keep)} of a ${fmtAmount(debtPusd)} PUSD loan`);
  // With that reserve, the stress test at the default settings pays two rescues before the reserve runs short.
  const walk = stressTest({ collateralXlm, debtPusd, reservePusd: keep, ...defaultSettings(debtPusd) }, m).sent;
  assert.ok(walk.slice(0, 2).every((r) => r.limitedBy !== "reserve"), JSON.stringify(walk.slice(0, 3).map((r) => r.limitedBy)));
  assert.equal(reserveExcess({ ...loan, reservePusd: debtPusd }), debtPusd - keep, "the whole borrow in the account: offer the rest back");
  assert.equal(reserveExcess({ ...loan, reservePusd: keep }), 0n);
  assert.equal(reserveExcess({ ...loan, reservePusd: keep + keep / 2n }), 0n, "up to half as much again is left alone");
  assert.equal(suggestedReserve({ ...loan, debtPusd: 0n }), 0n);
  assert.deepEqual(defaultSettings(debtPusd), { trigger: DEFAULTS.trigger, target: DEFAULTS.target, cap: ((debtPusd * 3n) / 10n / 10_000_000n) * 10_000_000n });
});

test("account ids: deterministic per owner and index", () => {
  const a = Keypair.random().publicKey();
  const b = Keypair.random().publicKey();
  const id = protectAccountId(chain, a, 0);
  assert.ok(StrKey.isValidContract(id));
  assert.equal(protectAccountId(chain, a, 0), id);
  assert.notEqual(protectAccountId(chain, a, 1), id);
  assert.notEqual(protectAccountId(chain, b, 0), id);
});

test("readback names the call, its arguments and the contracts", () => {
  const owner = Keypair.random().publicKey();
  const account = protectAccountId(chain, owner, 0);
  const names = namesFor(st, { [account]: "your account", [owner]: "your wallet" });
  const build = (plan: ReturnType<typeof pausePlan>) => {
    if (plan.build.kind !== "soroban") throw new Error("expected soroban");
    return new TransactionBuilder(new Account(owner, "1"), { fee: "1000000", networkPassphrase: Networks.TESTNET }).addOperation(plan.build.op).setTimeout(60).build();
  };

  const pause = readback(build(pausePlan(st, owner, account, true)), st, names);
  assert.equal(pause.source, owner);
  assert.equal(pause.fee, "0.1");
  assert.match(pause.calls.join("\n"), /your account\.set_paused\(true\)/);

  const withdraw = readback(build(withdrawPlan(st, owner, account, 50_0000000n)), st, names);
  assert.match(withdraw.calls.join("\n"), /PUSD token\.transfer/);
  assert.match(withdraw.calls.join("\n"), /your account/);
  assert.match(withdraw.calls.join("\n"), /50/);

  const deploy = readback(build(deployPlan(st, owner, 0)), st, names);
  assert.match(deploy.calls.join("\n"), new RegExp(`deploy a Parachute account \\(wasm ${st.wasm.account!.slice(0, 8)}\\.\\.\\.\\) from your wallet: owner your wallet, with the Parachute rescue delegate`));

  const repay = readback(build(repayPlan(st, owner, account, 100_0000000n)), st, names);
  assert.match(repay.calls.join("\n"), /Blend pool\.submit for your account: repay 100 PUSD/);
});

test("withFeeMargin raises the simulated resource fee by 20%, rounded up", async () => {
  const { SorobanDataBuilder } = await import("@stellar/stellar-sdk");
  const { withFeeMargin } = await import("./chain.ts");
  const sim = { minResourceFee: "66192", transactionData: new SorobanDataBuilder().setResourceFee("66192") } as unknown as Parameters<typeof withFeeMargin>[0];
  const out = withFeeMargin(sim);
  assert.equal(out.minResourceFee, "79431");
  assert.equal(out.transactionData.build().resourceFee.toString(), "79431");
});

test("the page's limits sit inside what guard.register enforces on chain", () => {
  assert.ok(LIMITS.triggerMin > GUARD_BOUNDS.triggerFloor);
  assert.ok(LIMITS.triggerMax <= GUARD_BOUNDS.triggerMax);
  assert.ok(LIMITS.targetMax <= GUARD_BOUNDS.targetMax);
});

test("every Soroban plan writes Blend's emission entries; plans that submit to the pool carry the instruction margin", () => {
  const owner = Keypair.random().publicKey();
  const account = protectAccountId(chain, owner, 0);
  const rule = blendEmissionKeys(st.contracts.pool!);
  const settings = { trigger: DEFAULTS.trigger, target: DEFAULTS.target, cap: 100_0000000n };
  const plans = {
    deploy: deployPlan(st, owner, 0),
    fund: fundPlan(st, owner, account, 1_000_0000000n),
    open: openPlan(st, owner, account, 1_000_0000000n, 100_0000000n, DEFAULTS.openHf),
    register: registerPlan(st, owner, account, settings, false),
    settings: registerPlan(st, owner, account, settings, true),
    pause: pausePlan(st, owner, account, true),
    resume: pausePlan(st, owner, account, false),
    reserve: reservePlan(st, owner, account, 10_0000000n),
    withdraw: withdrawPlan(st, owner, account, 10_0000000n),
    repay: repayPlan(st, owner, account, 10_0000000n),
  };
  for (const [name, p] of Object.entries(plans)) {
    assert.equal(p.build.kind, "soroban", name);
    if (p.build.kind !== "soroban") continue;
    assert.deepEqual(p.build.readWrite, rule, `${name} writes EmisData and UserEmis`);
    const submits = name === "open" || name === "repay";
    assert.equal(p.build.cpuMarginPct, submits ? POOL_SUBMIT_CPU_MARGIN_PCT : undefined, `${name} instruction margin`);
  }
  assert.equal(trustlinePlan(st).build.kind, "classic");
});
