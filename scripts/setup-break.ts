// npm run setup:break: the two live accounts the "Try to break it" page
// (web/break/) attacks. Run once per deployment; it writes
// deployments/break-targets.json. Nothing on the page is ever submitted: it
// simulates attacks against these accounts.
//
//   healthy  10,000 XLM supplied, 500 PUSD borrowed and kept in the account,
//            registered with trigger 1.05, target 1.15, cap 500. HF about 4.3
//            at XLM $0.30, so it stays above its trigger even when the crash
//            demo drops XLM to $0.225. Not paused. Target of the attacks that
//            go straight at the account and the rescue delegate.
//   paused   10,000 XLM supplied, 1,500 PUSD borrowed and kept in the account,
//            registered with trigger 1.5, target 2.0, cap 1,000. HF about 1.43
//            at XLM $0.30: under its own trigger without anyone moving the
//            shared oracle, so the guard's fee and amount checks can be
//            reached. Paused by its owner before it registers (a keeper
//            rescued it within one ledger when the pause came second), so
//            no keeper rescues it (keepers skip paused accounts:
//            keeper-run.ts) and every delegated rescue is refused. At $0.225 its HF is about 1.07, so Blend can
//            not liquidate it during the crash demo either.
//
// The owner key goes to .keys/break_owner.json (gitignored). It is needed only
// to pause or resume the paused account again.
//
// --only healthy|paused remakes one account and keeps the other's entry.
// --oz makes the OpenZeppelin targets the OZ attacks (9 to 13) need and keeps every other entry:
// three OZ smart accounts (contracts/oz/account, the v0.8.0 multisig example) owned by the same
// key as their one Delegated signer, each with the two Parachute rules on the demo guard's policy
// (contracts.oz_policy):
//   oz.healthy  as healthy above, not paused;
//   oz.paused   as paused above, paused through the policy (set_paused) before it registers;
//   oz.replay   as paused above but not paused: it is under its trigger at once, so it is rescued
//               (by a public keeper, or by this script after 30 s), and that rescue is the one
//               attack 12c replays when the RPC has no newer rescue of an OZ account.
// --replay <account> keeps that account's newest rescue as the one attack 6b
// replays when the RPC has no newer rescue of an unpaused account. When the
// account is one of this owner's and paused, it resumes it, so the replay
// meets the rescue delegate rather than the pause.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as core from "../packages/core/src/index.ts";
import { type Keypair, Operation, xdr } from "@stellar/stellar-sdk";
import { chain, createKey, deployContract, type Deployment, invoke, loadKey, loadState, log, read, REQ, request, ROOT, S7, saltFor, sv, txLink } from "./lib/net.ts";
import { extendRules, sendAsOwner } from "./lib/oz-owner.ts";

type Spec = { name: "healthy" | "paused"; borrow: bigint; trigger: bigint; target: bigint; cap: bigint; pause: boolean };
const ALL_SPECS: Spec[] = [
  { name: "healthy", borrow: 500n * S7, trigger: 10_500_000n, target: 11_500_000n, cap: 500n * S7, pause: false },
  { name: "paused", borrow: 1_500n * S7, trigger: 15_000_000n, target: 20_000_000n, cap: 1_000n * S7, pause: true },
];
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : undefined;
const SPECS = ALL_SPECS.filter((s) => !only || s.name === only);
const replay = process.argv.includes("--replay") ? process.argv[process.argv.indexOf("--replay") + 1] : undefined;

async function main(): Promise<void> {
  const st = loadState();
  if (!st?.contracts.guard || !st.wasm.account || !st.contracts.rescue_delegate) throw new Error("no deployments/testnet.json with a guard");
  const owner = loadKey("break_owner") ?? createKey("break_owner");
  if (!(await core.accountExists(chain, owner.publicKey()))) await chain.server.fundAddress(owner.publicKey());
  log(`owner ${owner.publicKey()} (.keys/break_owner.json)`);
  const XLM = st.assets.xlm!.sac;
  const PUSD = st.assets.pusd!.sac;
  const pool = st.contracts.pool!;
  const guard = st.contracts.guard!;
  const sent = await core.ensureFreshPrices(chain, st, owner, owner.publicKey());
  if (sent.length) log(`re-stamped ${sent.length} stale oracle price(s)`);

  const file = join(ROOT, "deployments", "break-targets.json");
  if (process.argv.includes("--oz")) {
    await ozTargets(st, owner, file);
    return;
  }
  if (replay) {
    const out = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const { lines } = await core.allRescues(chain, st, 0);
    const r = lines.find((l) => l.account === replay);
    if (!r) throw new Error(`no rescue of ${replay} in the RPC's event window`);
    log(`newest rescue of ${replay}: ledger ${r.ledger}, sent ${core.fmt7(r.sent)} PUSD ${txLink(r.hash)}`);
    const paused = await read<boolean>(owner.publicKey(), replay, "paused", []);
    if (paused) {
      const by = await read<string>(owner.publicKey(), replay, "owner", []);
      if (by !== owner.publicKey()) throw new Error(`${replay} is paused and not this owner's account`);
      const res = await invoke(owner, replay, "set_paused", [sv.bool(false)], { owners: { [replay]: owner.publicKey() } });
      log(`resumed ${replay}: ${txLink(res.hash)}`);
    }
    out.replay = { account: replay, hash: r.hash, ledger: r.ledger, sent: r.sent.toString() };
    writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
    log("wrote replay to deployments/break-targets.json");
    return;
  }
  const before = only && existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {
    ...before,
    note: "Live accounts attacked (in simulation only) by web/break/. Made by npm run setup:break.",
    owner: owner.publicKey(),
    guard,
    pool,
    rescueDelegate: st.contracts.rescue_delegate,
    createdAt: new Date().toISOString(),
  };
  for (const s of SPECS) {
    const dep = await deployContract(owner, st.wasm.account, saltFor(st.runId, `break:${s.name}:${Date.now().toString(36)}`), [sv.addr(owner.publicKey()), sv.addr(st.contracts.rescue_delegate)], `deploy ${s.name} account`);
    const acct = dep.id;
    log(`${s.name}: account ${acct}${dep.hash ? ` ${txLink(dep.hash)}` : ""}`);
    await chain.server.fundAddress(acct);
    const sign = { owners: { [acct]: owner.publicKey() } };
    const self3 = [sv.addr(acct), sv.addr(acct), sv.addr(acct)];
    const step = async (label: string, contract: string, method: string, args: Parameters<typeof invoke>[3]) => {
      const r = await invoke(owner, contract, method, args, sign);
      log(`  ${label}: ${txLink(r.hash)}`);
      return r.hash;
    };
    const txs: Record<string, string> = { deploy: dep.hash ?? "" };
    txs.supply = await step("supply 10,000 XLM", pool, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, 10_000n * S7)])]);
    txs.borrow = await step(`borrow ${core.fmt7(s.borrow)} PUSD, kept in the account`, pool, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, s.borrow)])]);
    if (s.pause) txs.pause = await step("pause rescues (before registering, so no keeper can rescue it first)", acct, "set_paused", [sv.bool(true)]);
    txs.register = await step(`register (trigger ${core.fmt7(s.trigger)}, target ${core.fmt7(s.target)}, cap ${core.fmt7(s.cap)})`, guard, "register", [sv.addr(acct), sv.i128(s.trigger), sv.i128(s.target), sv.i128(s.cap)]);
    const hf = await read<bigint>(owner.publicKey(), guard, "health", [sv.addr(acct)]);
    log(`  HF now ${core.fmt7(hf)}`);
    out[s.name] = { account: acct, trigger: core.fmt7(s.trigger), target: core.fmt7(s.target), cap: core.fmt7(s.cap), borrowed: core.fmt7(s.borrow), paused: s.pause, txs };
  }
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  log(`wrote deployments/break-targets.json`);
}

type OzSpec = { name: "healthy" | "paused" | "replay"; borrow: bigint; trigger: bigint; target: bigint; cap: bigint; pause: boolean };
const OZ_SPECS: OzSpec[] = [
  { name: "healthy", borrow: 500n * S7, trigger: 10_500_000n, target: 11_500_000n, cap: 500n * S7, pause: false },
  { name: "paused", borrow: 1_500n * S7, trigger: 15_000_000n, target: 20_000_000n, cap: 1_000n * S7, pause: true },
  { name: "replay", borrow: 1_500n * S7, trigger: 15_000_000n, target: 20_000_000n, cap: 1_000n * S7, pause: false },
];
/** Seconds the replay account waits for a public keeper before this script rescues it itself. */
const OZ_SELF_AFTER_S = 30;

/** --oz: the OpenZeppelin targets (see the header). Keeps every other entry of the file. */
async function ozTargets(st: Deployment, owner: Keypair, file: string): Promise<void> {
  const policy = st.contracts.oz_policy;
  const ozWasm = st.wasm.oz_account;
  if (!policy || !ozWasm) throw new Error("no contracts.oz_policy or wasm.oz_account in deployments/testnet.json: run npm run deploy:oz-policy");
  const me = owner.publicKey();
  const XLM = st.assets.xlm!.sac;
  const PUSD = st.assets.pusd!.sac;
  const pool = st.contracts.pool!;
  const guard = st.contracts.guard!;
  const call = (contract: string, fn: string, args: xdr.ScVal[]) => Operation.invokeContractFunction({ contract, function: fn, args });
  const policies = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: sv.addr(policy), val: xdr.ScVal.scvVoid() })]);
  const busy = { readWrite: core.blendEmissionKeys(pool), cpuMarginPct: 25 };
  const out = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const oz: Record<string, unknown> = { note: "OpenZeppelin smart accounts (v0.8.0 multisig example) with the two Parachute rules; made by npm run setup:break -- --oz.", owner: me, guard, pool, policy, createdAt: new Date().toISOString() };
  for (const s of OZ_SPECS) {
    const txs: Record<string, string> = {};
    const step = async (label: string, op: xdr.Operation, acct: string, o: Parameters<typeof sendAsOwner>[4] = {}) => {
      const r = await sendAsOwner(owner, op, label, acct, o);
      log(`  ${label}: ${txLink(r.hash)}`);
      txs[label] = r.hash;
      return r;
    };
    const dep = await deployContract(owner, ozWasm, saltFor(st.runId, `break:oz-${s.name}:${Date.now().toString(36)}`), [sv.vec([core.ozDelegated(me)]), xdr.ScVal.scvMap([])], `deploy OZ ${s.name} account`);
    const acct = dep.id;
    if (dep.hash) txs.deploy = dep.hash;
    log(`oz ${s.name}: account ${acct}${dep.hash ? ` ${txLink(dep.hash)}` : ""}`);
    for (const [name, target] of [[core.OZ_RULE_NAMES.pool, pool], [core.OZ_RULE_NAMES.debt, PUSD]] as const) {
      await step(`add_context_rule ${name}`, call(acct, "add_context_rule", [core.ozCallContract(target), sv.str(name), sv.void(), sv.vec([]), policies]), acct);
    }
    const rules = await core.ozRules(chain, me, policy, acct);
    if (!rules) throw new Error(`policy.rules(${acct}) reports no rules after both add_context_rule calls`);
    log(`  policy.rules: pool ${rules.pool}, debt ${rules.debt}`);
    const rent = await extendRules(owner, acct, rules);
    txs["extend the rules' rent"] = rent.hash;
    log(`  extend the rules' rent: ${txLink(rent.hash)} (they live ${rent.days.toFixed(1)} more days)`);
    await chain.server.fundAddress(acct);
    const self3 = [sv.addr(acct), sv.addr(acct), sv.addr(acct)];
    await step("supply 10,000 XLM", call(pool, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, 10_000n * S7)])]), acct, busy);
    await step(`borrow ${core.fmt7(s.borrow)} PUSD, kept in the account`, call(pool, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, s.borrow)])]), acct, busy);
    if (s.pause) await step("pause rescues through the policy (before registering)", call(policy, "set_paused", [sv.addr(acct), sv.bool(true)]), acct);
    const from = (await chain.server.getLatestLedger()).sequence;
    await step(`register (trigger ${core.fmt7(s.trigger)}, target ${core.fmt7(s.target)}, cap ${core.fmt7(s.cap)})`, call(guard, "register", [sv.addr(acct), sv.i128(s.trigger), sv.i128(s.target), sv.i128(s.cap)]), acct);
    log(`  HF now ${core.fmt7(await read<bigint>(me, guard, "health", [sv.addr(acct)]))}, paused ${await core.ozPaused(chain, me, policy, acct)}`);
    const entry: Record<string, unknown> = { account: acct, rules, trigger: core.fmt7(s.trigger), target: core.fmt7(s.target), cap: core.fmt7(s.cap), borrowed: core.fmt7(s.borrow), paused: s.pause, txs };
    if (s.name === "replay") {
      const rescue = await ozReplayRescue(st, owner, acct, policy, from);
      entry.rescue = rescue;
      oz.replay = { account: acct, hash: rescue.hash, ledger: rescue.ledger, sent: rescue.sent };
      oz.replayAccount = entry;
    } else oz[s.name] = entry;
  }
  out.oz = oz;
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  log("wrote oz to deployments/break-targets.json");
}

/** The rescue of the replay account: a public keeper's within OZ_SELF_AFTER_S, else this script's own (the keeper path, core rescuer.ts). */
async function ozReplayRescue(st: Deployment, owner: Keypair, acct: string, policy: string, from: number): Promise<{ hash: string; ledger: number; sent: string; keeper: string }> {
  const find = async () => (await core.allRescues(chain, st, from)).lines.find((l) => l.account === acct);
  const t0 = Date.now();
  while (Date.now() - t0 < OZ_SELF_AFTER_S * 1000) {
    const hit = await find();
    if (hit) {
      log(`  rescued by ${hit.keeper} in ledger ${hit.ledger}: ${txLink(hit.hash)}`);
      return { hash: hit.hash, ledger: hit.ledger, sent: hit.sent.toString(), keeper: hit.keeper };
    }
    await new Promise((r) => setTimeout(r, 5_000));
  }
  log(`  no public keeper rescue in ${OZ_SELF_AFTER_S} s: rescuing it with this key, the keeper path every keeper uses`);
  const keeper = new core.Keeper(chain, st, owner);
  await keeper.ensureTrustline();
  try {
    await keeper.rescue("oz replay", acct, { type: "oz", policy });
  } catch (e) {
    log(`  own rescue did not go through (${core.describeError(e)}); looking for anyone's`);
  }
  for (let i = 0; i < 12; i++) {
    const hit = await find();
    if (hit) {
      log(`  rescued by ${hit.keeper} in ledger ${hit.ledger}: ${txLink(hit.hash)}`);
      return { hash: hit.hash, ledger: hit.ledger, sent: hit.sent.toString(), keeper: hit.keeper };
    }
    await new Promise((r) => setTimeout(r, 5_000));
  }
  throw new Error(`no rescue of ${acct} in the RPC's events`);
}

main().catch((e) => {
  console.error(core.describeError(e));
  process.exit(1);
});
