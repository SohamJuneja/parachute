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
// --replay <account> keeps that account's newest rescue as the one attack 6b
// replays when the RPC has no newer rescue of an unpaused account. When the
// account is one of this owner's and paused, it resumes it, so the replay
// meets the rescue delegate rather than the pause.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as core from "../packages/core/src/index.ts";
import { chain, createKey, deployContract, invoke, loadKey, loadState, log, read, REQ, request, ROOT, S7, saltFor, sv, txLink } from "./lib/net.ts";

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

main().catch((e) => {
  console.error(core.describeError(e));
  process.exit(1);
});
