// node spike/oz/proof.ts   (spike, branch spike/oz-account; testnet only)
//
// An OpenZeppelin smart account (OZ Contracts for Stellar v0.8.0, examples/multisig-smart-account/account)
// holds a Blend loan on the demo pool and is rescued by `guard.rescue`, with the frozen guard and
// rescue_delegate wasm unchanged. The OZ account's two extra context rules (CallContract(pool),
// CallContract(PUSD)) have no signers and one policy, spike/oz/parachute-policy, which approves what
// rescue_delegate approves for the guard's arm.
//
// The guard pair here is a fresh instance of the deployed wasm (deployments/testnet.json wasm.guard,
// wasm.rescue_delegate), so the public keepers, which watch the live guard, never see this account.
// Keys: .keys/oz-spike.json (gitignored). Output: spike/oz/evidence.json.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  Account,
  Address,
  Asset,
  authorizeEntry,
  BASE_FEE,
  buildWithDelegatesEntry,
  Keypair,
  Networks,
  Operation,
  rpc,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import * as core from "../../packages/core/src/index.ts";

const ROOT = new URL("../../", import.meta.url);
const st0 = core.mergeDeployment(JSON.parse(readFileSync(new URL("deployments/testnet.json", ROOT), "utf8")));
const chain = core.makeChain({ rpcUrl: "https://soroban-testnet.stellar.org", passphrase: Networks.TESTNET, explorer: "https://stellar.expert/explorer/testnet" });
const server = chain.server;
const POOL = st0.contracts.pool!;
const PUSD = st0.assets.pusd!.sac;
const S7 = core.S7;

// ---------- keys and state ----------
const KEYS = new URL(".keys/oz-spike.json", ROOT);
type State = { owner: string; keeper: string; attacker: string; runId: string; ids: Record<string, string>; ruleIds?: { pool: number; pusd: number } };
function loadState(): State {
  if (existsSync(KEYS)) return JSON.parse(readFileSync(KEYS, "utf8"));
  mkdirSync(new URL(".keys/", ROOT), { recursive: true });
  const s: State = { owner: Keypair.random().secret(), keeper: Keypair.random().secret(), attacker: Keypair.random().secret(), runId: createHash("sha256").update(String(Date.now())).digest("hex").slice(0, 12), ids: {} };
  writeFileSync(KEYS, JSON.stringify(s, null, 1));
  return s;
}
const S = loadState();
const save = () => writeFileSync(KEYS, JSON.stringify(S, null, 1));
const owner = Keypair.fromSecret(S.owner);
const keeper = Keypair.fromSecret(S.keeper);
const attacker = Keypair.fromSecret(S.attacker);
const ev: Record<string, unknown> = { ozRelease: "OpenZeppelin/stellar-contracts v0.8.0 (ddc327eb)", runId: S.runId, txs: {} };
const tx = (k: string, h: string) => ((ev.txs as Record<string, string>)[k] = h);

// ---------- ScVal helpers for the OZ types (packages/accounts/src/smart_account/storage.rs) ----------
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const delegated = (g: string) => core.sv.vec([sym("Delegated"), core.sv.addr(g)]); // Signer::Delegated(Address)
const callContract = (c: string) => core.sv.vec([sym("CallContract"), core.sv.addr(c)]); // ContextRuleType::CallContract
const u32s = (ids: number[]) => core.sv.vec(ids.map((i) => core.sv.u32(i)));
/** AuthPayload { signers: Map<Signer, Bytes>, context_rule_ids: Vec<u32> } */
const authPayload = (signers: xdr.ScVal[], ids: number[]) =>
  core.sv.struct({
    context_rule_ids: u32s(ids),
    signers: xdr.ScVal.scvMap(signers.map((s) => new xdr.ScMapEntry({ key: s, val: xdr.ScVal.scvBytes(Buffer.alloc(0)) }))),
  });
const call = (contract: string, fn: string, args: xdr.ScVal[]) => Operation.invokeContractFunction({ contract, function: fn, args });

/** Every invocation of an entry's tree, depth first: the host's auth_contexts order. */
// SDK 17.4 XDR objects expose fields as properties ({ type, value } for unions), as packages/core reads them.
// deno-lint-ignore no-explicit-any
type X = any;
function flatten(inv: X): string[] {
  const f = inv.function;
  const here = f.type === "sorobanAuthorizedFunctionTypeContractFn" ? Address.fromScAddress(f.value.contractAddress).toString() : "create";
  return [here, ...inv.subInvocations.flatMap(flatten)];
}
const entryAddr = (e: xdr.SorobanAuthorizationEntry) => Address.fromScAddress(core.authAddress(e)).toString();

/** Signs an OZ account entry: the payload's rule ids, the given signers, and (for the owner) its own entry. */
async function ozEntries(e: xdr.SorobanAuthorizationEntry, acct: string, ids: number[], viaOwner: boolean, validUntil: number): Promise<xdr.SorobanAuthorizationEntry[]> {
  let payload: Uint8Array | undefined;
  const signed = await authorizeEntry(
    e,
    async (_pre, p) => {
      payload = p;
      return { signatureScVal: authPayload(viaOwner ? [delegated(owner.publicKey())] : [], ids) };
    },
    validUntil,
    chain.passphrase,
  );
  if (!viaOwner) return [signed];
  // Signer::Delegated(owner): owner.require_auth_for_args((AuthDigestPreimage,)) inside __check_auth (storage.rs:396-412 `authenticate`)
  const preimage = core.sv.struct({ account: core.sv.addr(acct), context_rule_ids: u32s(ids), signature_payload: xdr.ScVal.scvBytes(Buffer.from(payload!)) });
  const root = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(acct).toScAddress(), functionName: "__check_auth", args: [preimage] }),
    ),
    subInvocations: [],
  });
  return [signed, new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: root })];
}

type Rw = core.ReadWriteRule[];
/** prepareOp for an op an OZ account authorizes. `ruleFor` names the rule of each context; the owner signs when viaOwner. */
async function prepareOz(
  source: Keypair,
  op: xdr.Operation,
  label: string,
  acct: string,
  ruleFor: (contract: string) => number,
  viaOwner: boolean,
  o: { mode?: rpc.Api.SimulationAuthMode; readWrite?: Rw; cpuMarginPct?: number; delegates?: string } = {},
): Promise<{ tx: Transaction; sim: rpc.Api.SimulateTransactionSuccessResponse }> {
  const seq = (await server.getAccount(source.publicKey())).sequenceNumber();
  const build = (x: xdr.Operation) => new TransactionBuilder(new Account(source.publicKey(), seq), { fee: BASE_FEE, networkPassphrase: chain.passphrase }).addOperation(x).setTimeout(120).build();
  const sim = await server.simulateTransaction(build(op), undefined, o.mode ?? "record");
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`${label}: recording simulation failed\n${(sim as rpc.Api.SimulateTransactionErrorResponse).error}`);
  const validUntil = sim.latestLedger + 60;
  const auth: xdr.SorobanAuthorizationEntry[] = [];
  for (const e of sim.result?.auth ?? []) {
    if ((e.credentials as X).type === "sorobanCredentialsSourceAccount") auth.push(e);
    else if (entryAddr(e) !== acct) throw new Error(`${label}: unexpected entry for ${entryAddr(e)}`);
    else if (o.delegates) auth.push(buildWithDelegatesEntry({ entry: e, validUntilLedgerSeq: validUntil, delegates: [{ address: o.delegates }] }));
    else auth.push(...(await ozEntries(e, acct, flatten(e.rootInvocation).map(ruleFor), viaOwner, validUntil)));
  }
  const func = ((build(op).operations[0] as unknown) as { func: xdr.HostFunction }).func;
  const tx2 = build(Operation.invokeHostFunction({ func, auth }));
  const sim2 = await server.simulateTransaction(tx2, undefined, "enforce");
  if (!rpc.Api.isSimulationSuccess(sim2)) {
    const err = sim2 as rpc.Api.SimulateTransactionErrorResponse;
    throw Object.assign(new Error(`${label}: enforce simulation failed\n${err.error}`), { events: err.events ?? [] });
  }
  if (o.cpuMarginPct) core.withCpuMargin(sim2, o.cpuMarginPct);
  if (o.readWrite) core.withReadWrite(sim2, o.readWrite);
  return { tx: tx2, sim: sim2 };
}

async function send(source: Keypair, t: Transaction, label: string): Promise<core.Sent> {
  t.sign(source);
  const r = await core.sendAndPoll(chain, t, label);
  console.log(`  ${label}: ${r.hash}`);
  return r;
}
const assemble = (t: Transaction, sim: rpc.Api.SimulateTransactionSuccessResponse) => rpc.assembleTransaction(t, core.withFeeMargin(sim)).build();

async function upload(path: string, label: string): Promise<string> {
  const wasm = readFileSync(new URL(path, import.meta.url));
  const hash = createHash("sha256").update(wasm).digest("hex");
  if (!(await core.wasmExists(chain, Buffer.from(hash, "hex")))) tx(`upload ${label}`, (await core.invokeOp(chain, owner, Operation.uploadContractWasm({ wasm }), `upload ${label}`)).hash);
  console.log(`  ${label} wasm ${hash}`);
  return hash;
}
async function deploy(name: string, wasmHash: string, args: xdr.ScVal[]): Promise<string> {
  const salt = createHash("sha256").update(`oz-spike:${S.runId}:${name}`).digest();
  const r = await core.deployContract(chain, owner, wasmHash, salt, args, `deploy ${name}`);
  if (r.hash) tx(`deploy ${name}`, r.hash);
  S.ids[name] = r.id;
  save();
  console.log(`  ${name} ${r.id}`);
  return r.id;
}

// ---------- resources (as scripts/measure-rescue.ts) ----------
function resources(data: X) {
  const r = data.resources;
  return {
    instructions: Number(r.instructions),
    diskReadBytes: Number(r.diskReadBytes),
    writeBytes: Number(r.writeBytes),
    readOnly: r.footprint.readOnly.length,
    readWrite: r.footprint.readWrite.length,
    resourceFee: String(data.resourceFee),
  };
}
/** The first object under `o` with a `resources` field: the SorobanTransactionData in an envelope. */
function sorobanData(o: X, depth = 0): X {
  if (!o || typeof o !== "object" || depth > 8) return undefined;
  if ("resources" in o && "resourceFee" in o) return o;
  for (const v of Object.values(o)) {
    const f = sorobanData(v, depth + 1);
    if (f) return f;
  }
  return undefined;
}
async function limits() {
  const id = xdr.ConfigSettingId;
  const key = (s: xdr.ConfigSettingId) => xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: s }));
  const res = await server.getLedgerEntries(key(id.configSettingContractComputeV0), key(id.configSettingContractLedgerCostV0), key(id.configSettingContractLedgerCostExtV0));
  const out: Record<string, number | string> = {};
  for (const e of res.entries as X[]) {
    const c = e.val.configSetting;
    if (c.type === "configSettingContractComputeV0") out.instructions = String(c.contractCompute.txMaxInstructions);
    if (c.type === "configSettingContractLedgerCostV0") {
      out.diskReadBytes = c.contractLedgerCost.txMaxDiskReadBytes;
      out.writeBytes = c.contractLedgerCost.txMaxWriteBytes;
      out.writeEntries = c.contractLedgerCost.txMaxWriteLedgerEntries;
    }
    if (c.type === "configSettingContractLedgerCostExtV0") out.footprintEntries = c.contractLedgerCostExt.txMaxFootprintEntries;
  }
  return out;
}
async function txResources(hash: string) {
  const r = await server.getTransaction(hash);
  if (r.status !== "SUCCESS") throw new Error(`tx ${hash}: ${r.status}`);
  return { ledger: r.ledger, ...resources(sorobanData(r.envelopeXdr)) };
}

/** Simulates an attack; returns the contract errors the simulation reports (nothing is sent). */
async function probe(label: string, run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return `${label}: NOT refused`;
  } catch (e) {
    const msg = String((e as Error).message);
    const evs = ((e as { events?: xdr.DiagnosticEvent[] }).events ?? []).map((d) => {
      try {
        return JSON.stringify(scValToNative((d as X).event.body.v0.data), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
      } catch {
        return "";
      }
    });
    const codes = [...new Set([...msg.matchAll(/Error\((\w+), #?(\w+)\)/g)].map((m) => `Error(${m[1]}, ${m[2]})`))];
    // the host's diagnostic events: ["failing with contract error", N] from the contract that refused, and the
    // "failed account authentication" line naming the account and its error
    const hint = [...new Set(evs.filter((s) => /failing with contract error|failed account authentication|Unauthorized/.test(s)))].join(" ");
    return `${label}: refused ${codes.join(" ")} ${hint.slice(0, 400)}`;
  }
}

async function main(): Promise<void> {
  for (const k of [owner, keeper, attacker]) if (!(await core.accountExists(chain, k.publicKey()))) await server.fundAddress(k.publicKey());
  console.log(`owner ${owner.publicKey()}, keeper ${keeper.publicKey()}, attacker ${attacker.publicKey()}`);
  ev.owner = owner.publicKey();
  ev.keeper = keeper.publicKey();

  console.log("1. wasm (the guard pair's wasm is already on testnet, unchanged)");
  const ozHash = await upload("target/wasm32v1-none/release/oz_account.wasm", "oz_account");
  const policyHash = await upload("target/wasm32v1-none/release/parachute_policy.wasm", "parachute_policy");
  ev.wasm = { oz_account: ozHash, parachute_policy: policyHash, guard: st0.wasm.guard, rescue_delegate: st0.wasm.rescue_delegate };

  console.log("2. a fresh guard pair from the frozen wasm, the policy, the OZ account");
  const guardId = core.contractIdFor(chain, owner.publicKey(), createHash("sha256").update(`oz-spike:${S.runId}:guard`).digest());
  const delegate = await deploy("rescue_delegate", st0.wasm.rescue_delegate!, [core.sv.addr(guardId), core.sv.addr(POOL), core.sv.addr(PUSD)]);
  const guard = await deploy("guard", st0.wasm.guard!, [core.sv.addr(POOL), core.sv.addr(PUSD), core.sv.addr(delegate)]);
  if (guard !== guardId) throw new Error("guard id mismatch");
  const policy = await deploy("parachute_policy", policyHash, [core.sv.addr(delegate)]);
  const acct = await deploy("oz_account", ozHash, [core.sv.vec([delegated(owner.publicKey())]), xdr.ScVal.scvMap([])]);
  const st = { ...st0, contracts: { ...st0.contracts, guard, rescue_delegate: delegate } } as typeof st0;
  ev.contracts = { guard, rescue_delegate: delegate, parachute_policy: policy, oz_account: acct, pool: POOL, pusd: PUSD };
  const ownerRule = () => 0; // the account's Default rule (constructor): Delegated(owner)

  console.log("3. the owner adds the two Parachute rules (no signers, the policy)");
  if (!S.ruleIds) {
    const ids: number[] = [];
    for (const [name, target] of [["parachute pool", POOL], ["parachute pusd", PUSD]] as const) {
      const op = call(acct, "add_context_rule", [callContract(target), core.sv.str(name), xdr.ScVal.scvVoid(), core.sv.vec([]), xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: core.sv.addr(policy), val: xdr.ScVal.scvVoid() })])]);
      const p = await prepareOz(owner, op, `add rule ${name}`, acct, ownerRule, true);
      const r = await send(owner, assemble(p.tx, p.sim), `add_context_rule ${name}`);
      tx(`add_context_rule ${name}`, r.hash);
      ids.push(Number((scValToNative(r.ret!) as { id: number }).id));
    }
    S.ruleIds = { pool: ids[0]!, pusd: ids[1]! };
    save();
  }
  const rules = S.ruleIds;
  console.log(`  rule ids: pool ${rules.pool}, pusd ${rules.pusd}`);
  ev.ruleIds = rules;

  console.log("4. fund, open a Blend loan below the trigger, register with the guard");
  // core.readLoan reads a Parachute account's owner(); an OZ account has none, so read through the guard and the token.
  const loanState = async () => ({
    hf: await core.read<bigint>(chain, keeper.publicKey(), guard, "health", [core.sv.addr(acct)]),
    reserve: await core.read<bigint>(chain, keeper.publicKey(), PUSD, "balance", [core.sv.addr(acct)]),
    config: await core.read<Record<string, bigint> | undefined>(chain, keeper.publicKey(), guard, "account_config", [core.sv.addr(acct)]),
  });
  if (!(await loanState()).config) {
    const collateral = 2_000n * S7;
    const f = core.fundPlan(st, owner.publicKey(), acct, collateral).build as { op: xdr.Operation };
    tx("fund", (await core.invokeOp(chain, owner, f.op, "fund")).hash);
    await core.ensureFreshPrices(chain, st, owner);
    const m = await core.readMarketView(chain, st);
    const hfOpen = 1_0300000n; // under the 1.05 trigger: due at once, no price move (the shared oracle stays untouched)
    const borrow = core.borrowFor(collateral, hfOpen, m);
    const open = core.openPlan(st, owner.publicKey(), acct, collateral, borrow, hfOpen).build as { op: xdr.Operation; readWrite: Rw; cpuMarginPct: number };
    const p = await prepareOz(owner, open.op, "open", acct, ownerRule, true, { readWrite: open.readWrite, cpuMarginPct: open.cpuMarginPct });
    tx("open loan", (await send(owner, assemble(p.tx, p.sim), "open loan")).hash);
    const reg = core.registerPlan(st, owner.publicKey(), acct, { trigger: 1_0500000n, target: 1_1500000n, cap: borrow }, false).build as { op: xdr.Operation };
    const pr = await prepareOz(owner, reg.op, "register", acct, ownerRule, true);
    tx("register", (await send(owner, assemble(pr.tx, pr.sim), "guard.register")).hash);
  }
  const before = await loanState();
  console.log(`  HF ${core.fmt7(before.hf)}, reserve ${core.fmt7(before.reserve)} PUSD, trigger ${core.fmt7(before.config!.trigger!)}, target ${core.fmt7(before.config!.target!)}`);

  console.log("5. refusals, simulated (nothing sent)");
  const repay1 = call(POOL, "submit", [core.sv.addr(acct), core.sv.addr(acct), core.sv.addr(acct), core.sv.vec([core.request(core.REQ.REPAY, PUSD, 1n * S7)])]);
  const steal = call(PUSD, "transfer", [core.sv.addr(acct), core.sv.addr(attacker.publicKey()), core.sv.i128(1n * S7)]);
  const byRule = (c: string) => (c === POOL ? rules.pool : rules.pusd);
  const probes = [
    await probe("a. repay through the Parachute rule, no arm", () => prepareOz(attacker, repay1, "a", acct, byRule, false)),
    await probe("b. PUSD to the attacker through the Parachute rule, no arm", () => prepareOz(attacker, steal, "b", acct, byRule, false)),
    await probe("c. PUSD to the attacker through the owner rule, no signature", () => prepareOz(attacker, steal, "c", acct, ownerRule, false)),
    await probe(
      "d. guard.rescue with the rescue delegate attached (the keepers' path for Parachute accounts)",
      async () => {
        const q = await core.read<Record<string, bigint>>(chain, keeper.publicKey(), guard, "quote", [core.sv.addr(acct)]);
        return prepareOz(keeper, call(guard, "rescue", [core.sv.addr(acct), core.sv.addr(keeper.publicKey()), core.sv.i128(q.amount!), core.sv.i128(q.suggested_fee!)]), "d", acct, byRule, false, { mode: "record_allow_nonroot", delegates: delegate });
      },
    ),
  ];
  for (const p of probes) console.log(`  ${p}`);
  ev.refusals = probes;

  console.log("6. the keeper: guard.rescue, the OZ entries signed with no signers and the Parachute rule ids");
  if (!(await core.read(chain, keeper.publicKey(), PUSD, "balance", [core.sv.addr(keeper.publicKey())]).catch(() => undefined))) {
    tx("keeper trustline", (await core.classic(chain, keeper, [Operation.changeTrust({ asset: new Asset(st0.assets.pusd!.code, st0.assets.pusd!.issuer) })], "keeper PUSD trustline")).hash);
  }
  const quote = await core.read<Record<string, bigint>>(chain, keeper.publicKey(), guard, "quote", [core.sv.addr(acct)]);
  console.log(`  quote: HF ${core.fmt7(quote.hf!)}, amount ${core.fmt7(quote.amount!)}, fee ${core.fmt7(quote.suggested_fee!)} (${quote.fee_bps} bps), predicted HF ${core.fmt7(quote.hf_after!)}`);
  const rescueOp = call(guard, "rescue", [core.sv.addr(acct), core.sv.addr(keeper.publicKey()), core.sv.i128(quote.amount!), core.sv.i128(quote.suggested_fee!)]);
  const p = await prepareOz(keeper, rescueOp, "rescue", acct, byRule, false, { mode: "record_allow_nonroot" });
  const auth = (p.tx.operations[0] as X).auth as X[];
  ev.rescueAuth = auth.map((e) => ({
    credentials: e.credentials.type,
    address: e.credentials.type === "sorobanCredentialsSourceAccount" ? "source" : entryAddr(e),
    contexts: flatten(e.rootInvocation),
    signature: e.credentials.type === "sorobanCredentialsSourceAccount" ? null : JSON.stringify(scValToNative(e.credentials.value.signature), (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
  }));
  console.log(`  auth: ${JSON.stringify(ev.rescueAuth)}`);
  const { ready } = core.assembleRescue(p.tx, p.sim, POOL);
  const simUse = resources(sorobanData(ready.toEnvelope()));
  const sent = await send(keeper, ready, "guard.rescue (OZ account)");
  tx("rescue", sent.hash);
  const report = scValToNative(sent.ret!) as Record<string, bigint>;
  const after = await loanState();
  console.log(`  report: HF ${core.fmt7(report.hf_before!)} -> ${core.fmt7(report.hf_after!)}, repaid ${core.fmt7(report.repaid!)}, fee ${core.fmt7(report.fee!)}`);
  console.log(`  after: HF ${core.fmt7(after.hf)}, reserve ${core.fmt7(after.reserve)} PUSD`);
  const use = await core.read(chain, keeper.publicKey(), policy, "get_use", [core.sv.addr(acct)]);
  const arm = await core.read(chain, keeper.publicKey(), delegate, "get_arm", [core.sv.addr(acct)]);
  ev.result = { before: { hf: before.hf, reserve: before.reserve }, report, after: { hf: after.hf, reserve: after.reserve }, policyUse: use, delegateArm: arm };

  console.log("7. resources against a Parachute-account rescue and the network limits");
  const ozRes = await txResources(sent.hash);
  const parachuteRes = await txResources("4674a1208fa26eec441183a4232061a0c60efa3dcaba593f2b49e4d217233bc1"); // the S1 demo rescue, 2026-12-28
  const lim = await limits();
  ev.resources = { ozRescue: ozRes, ozRescueSimulated: simUse, parachuteRescue4674a120: parachuteRes, limits: lim };
  console.log(JSON.stringify(ev.resources, null, 1));

  console.log("8. replay in a later ledger, simulated");
  const later = [
    await probe("e. the same repay again, later ledger", () => prepareOz(attacker, repay1, "e", acct, byRule, false)),
    await probe("f. the fee transfer again, later ledger", () => prepareOz(attacker, call(PUSD, "transfer", [core.sv.addr(acct), core.sv.addr(keeper.publicKey()), core.sv.i128(quote.suggested_fee!)]), "f", acct, byRule, false)),
  ];
  for (const l of later) console.log(`  ${l}`);
  ev.replays = later;

  writeFileSync(new URL("evidence.json", import.meta.url), JSON.stringify(ev, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1));
  console.log("wrote spike/oz/evidence.json");
}

/** Follow-up: borrow back under the trigger (owner rule), probe with recipients that can hold PUSD, and
 *  simulate a second rescue for steady-state resources (nothing but the borrow is sent). */
async function again(): Promise<void> {
  const ids = S.ids;
  const [guard, delegate, policy, acct] = [ids.guard!, ids.rescue_delegate!, ids.parachute_policy!, ids.oz_account!];
  const rules = S.ruleIds!;
  const st = { ...st0, contracts: { ...st0.contracts, guard, rescue_delegate: delegate } } as typeof st0;
  const prev = JSON.parse(readFileSync(new URL("evidence.json", import.meta.url), "utf8"));
  const hf = () => core.read<bigint>(chain, keeper.publicKey(), guard, "health", [core.sv.addr(acct)]);
  let h = await hf();
  console.log(`HF ${core.fmt7(h)}`);
  if (h >= 1_0500000n) {
    await core.ensureFreshPrices(chain, st, owner);
    const m = await core.readMarketView(chain, st);
    const extra = core.borrowFor(2_000n * S7, 1_0300000n, m) - core.borrowFor(2_000n * S7, h, m);
    const op = call(POOL, "submit", [core.sv.addr(acct), core.sv.addr(acct), core.sv.addr(acct), core.sv.vec([core.request(core.REQ.BORROW, PUSD, extra)])]);
    const p = await prepareOz(owner, op, "borrow", acct, () => 0, true, { readWrite: core.blendEmissionKeys(POOL), cpuMarginPct: 25 });
    prev.txs["borrow back under the trigger"] = (await send(owner, assemble(p.tx, p.sim), `borrow ${core.fmt7(extra)} PUSD`)).hash;
    h = await hf();
    console.log(`HF ${core.fmt7(h)}`);
  }
  const byRule = (c: string) => (c === POOL ? rules.pool : rules.pusd);
  const toContract = call(PUSD, "transfer", [core.sv.addr(acct), core.sv.addr(policy), core.sv.i128(1n * S7)]); // a C address holds PUSD without a trustline
  const toKeeper = call(PUSD, "transfer", [core.sv.addr(acct), core.sv.addr(keeper.publicKey()), core.sv.i128(1n * S7)]);
  const q = await core.read<Record<string, bigint>>(chain, keeper.publicKey(), guard, "quote", [core.sv.addr(acct)]);
  const rescueOp = call(guard, "rescue", [core.sv.addr(acct), core.sv.addr(keeper.publicKey()), core.sv.i128(q.amount!), core.sv.i128(q.suggested_fee!)]);
  const probes = [
    await probe("b. PUSD out to another contract through the Parachute rule, no arm", () => prepareOz(attacker, toContract, "b", acct, byRule, false)),
    await probe("b2. PUSD to the keeper through the Parachute rule, outside a rescue", () => prepareOz(attacker, toKeeper, "b2", acct, byRule, false)),
    await probe("c. PUSD out through the owner rule, no signature", () => prepareOz(attacker, toContract, "c", acct, () => 0, false)),
    await probe("d. guard.rescue with the rescue delegate attached (the keepers' path for Parachute accounts)", () =>
      prepareOz(keeper, rescueOp, "d", acct, byRule, false, { mode: "record_allow_nonroot", delegates: delegate })),
    await probe("e. the first rescue's repay again (pool.submit, Parachute rule), arm from ledger " + String(prev.result?.delegateArm?.ledger), () =>
      prepareOz(attacker, call(POOL, "submit", [core.sv.addr(acct), core.sv.addr(acct), core.sv.addr(acct), core.sv.vec([core.request(core.REQ.REPAY, PUSD, 1n * S7)])]), "e", acct, byRule, false)),
    await probe("g. guard.rescue with a larger fee than quoted", () =>
      prepareOz(keeper, call(guard, "rescue", [core.sv.addr(acct), core.sv.addr(keeper.publicKey()), core.sv.i128(q.amount!), core.sv.i128(q.max_fee! + 1n)]), "g", acct, byRule, false, { mode: "record_allow_nonroot" })),
  ];
  for (const x of probes) console.log(`  ${x}`);
  // a second rescue, simulated only: steady state, after the first one paid the one-time TTL extensions
  const p2 = await prepareOz(keeper, rescueOp, "rescue 2 (simulated)", acct, byRule, false, { mode: "record_allow_nonroot" });
  const { ready } = core.assembleRescue(p2.tx, p2.sim, POOL);
  const second = resources(sorobanData(ready.toEnvelope()));
  console.log(`  second rescue simulated (quote HF ${core.fmt7(q.hf!)}, amount ${core.fmt7(q.amount!)}, fee ${core.fmt7(q.suggested_fee!)}): ${JSON.stringify(second)}`);
  prev.followUp = { hf: h, quote: q, probes, secondRescueSimulated: second };
  writeFileSync(new URL("evidence.json", import.meta.url), JSON.stringify(prev, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1));
  console.log("updated spike/oz/evidence.json");
}

(process.argv.includes("--again") ? again() : main()).catch((e) => {
  console.error(core.describeError(e, new core.ErrorNamer(st0)));
  for (const d of (e as { events?: xdr.DiagnosticEvent[] }).events ?? []) {
    try {
      console.error("  ev", JSON.stringify(scValToNative((d as X).event.body.v0.data), (_k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 300));
    } catch {}
  }
  process.exit(1);
});
