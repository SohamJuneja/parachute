// npm run drill:oz -- [--pool blend] [--passkey] [--keeper G...] [--self] [--out <file>]
//
// An OpenZeppelin smart account, protected by the LIVE guard through the Parachute policy, rescued by
// a public keeper. The account is OZ Contracts for Stellar v0.8.0's multisig example
// (contracts/oz/account, unchanged; wasm.oz_account), owned by a throwaway friendbot key as its one
// `Delegated` signer. Needs no keys.
//   1. demo pool: under the shared oracle lock, set XLM to $0.30;
//   2. deploy the OZ account (constructor: signers [Delegated(owner)], no policies: its Default
//      rule 0), then the owner adds the two Parachute rules, one transaction each:
//      `CallContract(pool)` and `CallContract(debt asset)`, no signers, the policy
//      (contracts.oz_policy or blendTestnetPool.oz_policy) as their one policy; check
//      `policy.rules(account)` names them; the owner pays the rules' rent (core ozExtendRules) and
//      checks they live more than 30 days, which a public keeper needs to keep them alive;
//   3. friendbot funds the account; the owner supplies 10,000 XLM, borrows 1,710 PUSD and keeps it
//      as the reserve, and registers with the live guard (trigger 1.05, target 1.15, cap 500). Every
//      owner call goes through the Default rule: the owner's AuthPayload names Delegated(owner), and
//      the owner, as the transaction's source, authorizes account.__check_auth(AuthDigestPreimage);
//   4. set XLM to $0.245 (HF about 1.02) and release the lock, as drill:keeper does, so the public
//      keeper acts alone (keeper-state.ts lockDeferral);
//   5. wait for the guard's rescue event for the account and check its keeper is --keeper or one of
//      deployments/public-keeper.json;
//   6. run the TTL admission keeper:service runs in each TTL pass (ttl.ts dependencyEntries on
//      keeper-run.ts ttlDependencies, with a fresh ozUpkeep set and the rule ids read again) and check
//      it takes the account into upkeep, its two rules and their policy entry among the watched entries.
// Then it restores XLM $0.30 under a fresh lock unless another run holds the lock.
// --pool blend: Blend's TestnetV2 pool. Fixed-price oracle, so no lock and no drop: 1,200 XLM and a
// USDC borrow to just under HF 1.04 (as drill:keeper --pool blend), repaid after the rescue.
// --self: the drill's own key rescues after DRILL_SELF_AFTER_S (default 30) if no public keeper has,
// with the keeper path every keeper would use (core oz.ts ozRescueAuth). It proves the live guard,
// delegate and policy rescue an OZ account; it is not the public-keeper proof, and it says so.
// --passkey: the account's one owner is a passkey instead of the friendbot key. SDF's Smart Account
// Kit (core oz-passkey.ts) deploys the same wasm with one signer, External(the kit's WebAuthn
// verifier, P-256 public key ++ credential id), and the passkey signs every owner call in steps 2
// and 3 (the rules through the kit's admin path, the rest through kit.signAuthEntry). The passkey
// is scripts/lib/soft-passkey.ts, a P-256 key in this process that answers the kit's WebAuthn calls
// as a browser does; the verifier checks its signatures as any passkey's. The friendbot key is then
// only the fee key: every transaction's source and the kit's deployer, no signer on the account.
// The keepers rescue it as any OZ account: the Parachute rules have no signers.
// The run is recorded in deployments/testnet.json oz.drill.<demo|blend> (with --passkey,
// oz.drill.<passkey|passkey-blend>), which the README cites; --out <file> writes the record to that
// file instead and leaves deployments/testnet.json alone.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Account, Asset, BASE_FEE, Keypair, Operation, rpc, scValToNative, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";
import { poolViews, ttlDependencies } from "../packages/core/src/keeper-run.ts";
import type { State } from "../packages/core/src/keeper-state.ts";
import { MemoryStorage } from "smart-account-kit";
import { connectedSigner, ozPasskeySigner, PASSKEY_KIT, passkeyKit } from "../packages/core/src/oz-passkey.ts";
import { blendFaucet } from "./lib/blend-faucet.ts";
import { SoftPasskey } from "./lib/soft-passkey.ts";
import { extendRules } from "./lib/oz-owner.ts";
import { chain, explain, loadState, log, read, REQ, request, ROOT, S7, saltFor, saveState, sv, txLink } from "./lib/net.ts";

const arg = (n: string): string | undefined => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const blend = arg("--pool") === "blend";
const self = process.argv.includes("--self");
const passkey = process.argv.includes("--passkey");
const out = arg("--out");
const listed = core.publicKeepers(JSON.parse(readFileSync(join(ROOT, "deployments", "public-keeper.json"), "utf8")));
const who = (g: string): string => (core.keeperLabel(listed, g) ? `${core.keeperLabel(listed, g)} (${g})` : g);
const WAIT_S = Number(process.env.DRILL_WAIT_S ?? 300);
const SELF_AFTER_S = Number(process.env.DRILL_SELF_AFTER_S ?? 30);
const TOP_UP_ABOVE_UTIL = BigInt(Math.round(Number(process.env.DRILL_TOP_UP_ABOVE_PCT ?? 90) * 1e5));
const pct = (u: bigint): string => `${(Number(u) / 1e5).toFixed(2)}%`;

// deno-lint-ignore no-explicit-any
type X = any;

/**
 * Simulates `op`, gives every entry of the OZ account its signature, re-simulates in enforce mode and
 * assembles; unsigned. `owner`: the owner path through `ruleIds` (one per context), with the owner as
 * the source. Otherwise `keeper`: no signers (the keeper path, core ozRescueAuth).
 */
async function prepareOz(
  source: string,
  op: xdr.Operation,
  label: string,
  account: string,
  how: { owner: string } | { passkey: core.CustomSigner } | { keeper: { rules: { pool: number; debt: number }; pool: string; fee: bigint } },
  o: { readWrite?: core.ReadWriteRule[]; cpuMarginPct?: number } = {},
): Promise<{ tx: Transaction; sim: rpc.Api.SimulateTransactionSuccessResponse }> {
  const seq = (await chain.server.getAccount(source)).sequenceNumber();
  const build = (x: xdr.Operation) => new TransactionBuilder(new Account(source, seq), { fee: BASE_FEE, networkPassphrase: chain.passphrase }).addOperation(x).setTimeout(120).build();
  const mode: rpc.Api.SimulationAuthMode = "keeper" in how ? "record_allow_nonroot" : "record";
  const sim = await chain.server.simulateTransaction(build(op), undefined, mode);
  if (!rpc.Api.isSimulationSuccess(sim) || rpc.Api.isSimulationRestore(sim)) {
    const err = (sim as rpc.Api.SimulateTransactionErrorResponse).error ?? "needs a restore";
    throw new core.SimFailed(`${label}: ${mode} simulation failed\n${err}`, err, (sim as rpc.Api.SimulateTransactionErrorResponse).events ?? []);
  }
  const validUntil = sim.latestLedger + 60;
  const entries = sim.result?.auth ?? [];
  let auth: xdr.SorobanAuthorizationEntry[];
  if ("owner" in how) {
    auth = [];
    for (const e of entries) {
      if ((e.credentials as X).type === "sorobanCredentialsSourceAccount") auth.push(e);
      else auth.push(...(await core.ozOwnerEntries(e, { account, owner: how.owner, ruleIds: core.ozContexts(e.rootInvocation).map(() => core.OZ_DEFAULT_RULE), validUntil, passphrase: chain.passphrase })));
    }
  } else if ("passkey" in how) {
    auth = [];
    for (const e of entries) auth.push(...[(e.credentials as X).type === "sorobanCredentialsSourceAccount" ? e : await how.passkey(e, validUntil)].flat());
  } else {
    auth = await core.ozRescueAuth(entries, { account, ...how.keeper, validUntil, passphrase: chain.passphrase });
  }
  const func = ((build(op).operations[0] as unknown) as { func: xdr.HostFunction }).func;
  const tx2 = build(Operation.invokeHostFunction({ func, auth }));
  const sim2 = await chain.server.simulateTransaction(tx2, undefined, "enforce");
  if (!rpc.Api.isSimulationSuccess(sim2)) {
    const err = (sim2 as rpc.Api.SimulateTransactionErrorResponse).error;
    throw new core.SimFailed(`${label}: enforce simulation failed\n${err}`, err, (sim2 as rpc.Api.SimulateTransactionErrorResponse).events ?? []);
  }
  if (o.cpuMarginPct) core.withCpuMargin(sim2, o.cpuMarginPct);
  if (o.readWrite) core.withReadWrite(sim2, o.readWrite);
  return { tx: tx2, sim: sim2 };
}

async function main(): Promise<void> {
  const st0 = loadState();
  if (!st0?.contracts.guard) throw new Error("no deployments/testnet.json");
  const view = poolViews(st0).find((v) => v.name === (blend ? "Blend TestnetV2" : "demo pool"));
  if (!view) throw new Error(blend ? "no blendTestnetPool in deployments/testnet.json" : "no demo pool");
  const st = view.st;
  const policy = blend ? st0.blendTestnetPool?.oz_policy : st0.contracts.oz_policy;
  const ozWasm = st0.wasm.oz_account;
  if (!policy || !ozWasm) throw new Error("no oz_policy or wasm.oz_account in deployments/testnet.json: run npm run deploy:oz-policy");
  const debt = st.assets.pusd!.code;
  const XLM = st.assets.xlm!.sac;
  const PUSD = st.assets.pusd!.sac;
  const pool = st.contracts.pool!;
  const guard = st.contracts.guard!;
  const owner = Keypair.random();
  await chain.server.fundAddress(owner.publicKey());
  const me = owner.publicKey();
  const namer = new core.ErrorNamer(st0);
  log(`${view.name}: OZ drill, ${passkey ? `owner a passkey (smart-account-kit ${PASSKEY_KIT.version}), fee key ${me} (friendbot)` : `owner ${me} (friendbot)`}, policy ${policy}, guard ${guard}`);
  const soft = new SoftPasskey("http://localhost", "localhost");
  const storage = new MemoryStorage();
  const kit = passkey ? passkeyKit({ rpcUrl: st0.network.rpc, passphrase: chain.passphrase, accountWasm: ozWasm, feeSecret: owner.secret(), storage, webAuthn: soft, rpId: "localhost", allowedOrigins: ["http://localhost"] }) : undefined;
  let signer: core.CustomSigner | undefined;
  const record: core.OzDrill = { at: new Date().toISOString(), account: "", owner: me, rules: { pool: -1, debt: -1 }, txs: {} };
  const sent = (label: string, r: { hash: string }) => {
    record.txs[label] = r.hash;
    log(`  ${label}: ${txLink(r.hash)}`);
  };
  const sendOz = async (label: string, op: xdr.Operation, account: string, o: { readWrite?: core.ReadWriteRule[]; cpuMarginPct?: number } = {}): Promise<core.Sent> => {
    const p = await prepareOz(me, op, label, account, signer ? { passkey: signer } : { owner: me }, o);
    const t = rpc.assembleTransaction(p.tx, core.withFeeMargin(p.sim)).build();
    t.sign(owner);
    const r = await core.sendAndPoll(chain, t, label);
    sent(label, r);
    return r;
  };
  const call = (contract: string, fn: string, args: xdr.ScVal[]) => Operation.invokeContractFunction({ contract, function: fn, args });

  const lock = new core.OracleLock(chain, st, owner, { onWait: (w) => log(`oracle lock held by ${w.holder}, about ${w.secondsLeft}s left; waiting`) });
  const setXlm = async (price: string) => {
    await lock.renew();
    const r = await core.setPrice(chain, st, owner, XLM, core.parse7(price));
    log(`XLM -> $${price}: ${txLink(r.hash)}`);
  };
  let dropped = false;
  let cleanUp: (() => Promise<void>) | undefined;
  try {
    if (!blend) {
      await lock.acquire();
      log("took the oracle lock");
      await setXlm("0.30");
      await core.setPrice(chain, st, owner, PUSD, core.PUSD_PRICE);
    }

    // 2. the account and its two Parachute rules
    const dep = kit ? await deployWithPasskey(kit) : await core.deployContract(chain, owner, ozWasm, saltFor(st.runId, `oz-drill:${Date.now().toString(36)}`), [sv.vec([core.ozDelegated(me)]), xdr.ScVal.scvMap([])], "deploy OZ account");
    const acct = dep.id;
    if (kit) {
      const status = await core.readOzStatus(chain, st, { policy, guard, rescue_delegate: st.contracts.rescue_delegate!, accountWasm: ozWasm, release: "" }, me, acct, await connectedSigner(kit, storage));
      if (status.ownerRule !== core.OZ_DEFAULT_RULE) throw new Error(`the passkey signs for rule ${status.ownerRule}, not the Default rule ${core.OZ_DEFAULT_RULE}`);
      signer = ozPasskeySigner(kit, { account: acct, ruleId: core.OZ_DEFAULT_RULE, source: me, rpcUrl: st0.network.rpc, passphrase: chain.passphrase });
      const cred = (await storage.get(kit.credentialId!))!;
      record.owner = me;
      record.passkey = { kit: `${PASSKEY_KIT.name} ${PASSKEY_KIT.version}`, verifier: PASSKEY_KIT.verifier, credentialId: cred.credentialId, publicKey: Buffer.from(cred.publicKey).toString("hex"), signatures: 0 };
      log(`the account's one signer: External(${PASSKEY_KIT.verifier}, passkey ${cred.credentialId.slice(0, 12)}...); the fee key is no signer on it`);
    }
    record.account = acct;
    namer.addOzAccount(acct, "drill OZ account");
    if (dep.hash) record.txs["deploy OZ account"] = dep.hash;
    log(`OZ account ${acct}${dep.hash ? `: ${txLink(dep.hash)}` : ""}`);
    const policies = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: sv.addr(policy), val: xdr.ScVal.scvVoid() })]);
    const ids: number[] = [];
    for (const [name, target] of [[core.OZ_RULE_NAMES.pool, pool], [core.OZ_RULE_NAMES.debt, PUSD]] as const) {
      const r = await sendOz(`add_context_rule ${name}`, call(acct, "add_context_rule", [core.ozCallContract(target), sv.str(name), sv.void(), sv.vec([]), policies]), acct);
      ids.push(Number((scValToNative(r.ret!) as { id: number }).id));
    }
    const rules = await core.ozRules(chain, me, policy, acct);
    if (!rules || rules.pool !== ids[0] || rules.debt !== ids[1]) throw new Error(`policy.rules(${acct}) is ${JSON.stringify(rules)}, the account made rules ${ids}`);
    record.rules = rules;
    log(`policy.rules: pool ${rules.pool}, debt ${rules.debt}; paused ${await core.ozPaused(chain, me, policy, acct)}`);
    // The rules' rent: past the 30 days a public keeper needs before it keeps them alive.
    const rent = await extendRules(owner, acct, rules);
    sent("extend the rules' rent", rent);
    record.ruleDays = Number(rent.days.toFixed(1));
    log(`  the rules and their policy entry live ${rent.days.toFixed(1)} more days`);

    // 3. the loan and the registration
    await chain.server.fundAddress(acct);
    const self3 = [sv.addr(acct), sv.addr(acct), sv.addr(acct)];
    const busy = { readWrite: core.blendEmissionKeys(pool), cpuMarginPct: 25 };
    const supply = (blend ? 1_200n : 10_000n) * S7;
    const borrow = blend ? core.borrowFor(supply, 10_400_000n, await core.readMarketView(chain, st)) + S7 : 1_710n * S7;
    if (blend) {
      let u = await core.reserveUtilization(chain, me, pool, PUSD);
      log(`${debt}: ${pct(u.util)} utilized (max ${pct(u.maxUtil)})`);
      if (u.util > TOP_UP_ABOVE_UTIL) {
        log(`  Blend testnet faucet: ${txLink((await blendFaucet(owner)).hash)}`);
        const got = BigInt(await read<bigint>(me, PUSD, "balance", [sv.addr(me)]));
        const r = await core.invoke(chain, owner, pool, "submit", [sv.addr(me), sv.addr(me), sv.addr(me), sv.vec([request(REQ.SUPPLY, PUSD, got)])], { readWrite: core.blendEmissionKeys(pool), cpuMarginPct: 15 });
        log(`  supply ${core.fmt7(got)} ${debt} from the drill key (left in the pool): ${txLink(r.hash)}`);
        u = await core.reserveUtilization(chain, me, pool, PUSD);
      }
      const after = core.utilizationOf(u.supplied, u.borrowed + borrow);
      if (after > u.maxUtil) throw new Error(`borrowing ${core.fmt7(borrow)} ${debt} would take it to ${pct(after)}, over the max ${pct(u.maxUtil)} (InvalidUtilRate 1207)`);
    }
    await sendOz(`supply ${core.fmt7(supply)} XLM`, call(pool, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, supply)])]), acct, busy);
    await sendOz(`borrow ${core.fmt7(borrow)} ${debt}`, call(pool, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, borrow)])]), acct, busy);
    if (blend)
      cleanUp = async () => {
        const left = BigInt(await read<bigint>(me, PUSD, "balance", [sv.addr(acct)]));
        if (left > 0n) await sendOz(`repay ${core.fmt7(left)} ${debt} (clean-up)`, call(pool, "submit", [...self3, sv.vec([request(REQ.REPAY, PUSD, left)])]), acct, busy);
      };
    const from = (await chain.server.getLatestLedger()).sequence;
    await sendOz("guard.register", call(guard, "register", [sv.addr(acct), sv.i128(10_500_000n), sv.i128(11_500_000n), sv.i128(500n * S7)]), acct);
    if (record.passkey) record.passkey.signatures = soft.signatures;
    log(`opened: ${core.fmt7(supply)} XLM supplied, ${core.fmt7(borrow)} ${debt} borrowed and kept as the reserve, registered on the live guard (trigger 1.05, target 1.15, cap 500)`);

    // 4. the drop
    if (blend) log(`no price drop on ${view.name} (fixed oracle): HF ${core.fmt7(await read<bigint>(me, guard, "health", [sv.addr(acct)]))}`);
    else {
      await setXlm("0.245");
      dropped = true;
      await lock.release();
      log("released the oracle lock: the keepers are on their own now");
    }

    // 5. the rescue
    const t0 = Date.now();
    let rescue: core.RescueLine | undefined;
    let selfTried = false;
    while (Date.now() - t0 < WAIT_S * 1000) {
      await new Promise((r) => setTimeout(r, 10_000));
      const { lines } = await core.rescueHistory(chain, st, acct, from);
      rescue = lines.at(-1);
      if (rescue) break;
      const hf = await read<bigint>(me, guard, "health", [sv.addr(acct)]).catch(() => undefined);
      log(`not rescued yet (${Math.round((Date.now() - t0) / 1000)} s, HF ${hf === undefined ? "?" : core.fmt7(hf)})`);
      if (self && !selfTried && Date.now() - t0 > SELF_AFTER_S * 1000) {
        selfTried = true;
        log(`--self: no public keeper after ${SELF_AFTER_S} s; the drill key rescues through the keeper path (core ozRescueAuth)`);
        const kp = owner; // a keeper needs a debt-asset trustline for its fee
        await core.classic(chain, kp, [Operation.changeTrust({ asset: new Asset(st.assets.pusd!.code, st.assets.pusd!.issuer) })], "drill keeper trustline").then((r) => sent("drill keeper trustline", r)).catch(() => {});
        const q = await read<Record<string, bigint>>(me, guard, "quote", [sv.addr(acct)]);
        const op = call(guard, "rescue", [sv.addr(acct), sv.addr(me), sv.i128(q.amount!), sv.i128(q.suggested_fee!)]);
        const p = await prepareOz(me, op, "guard.rescue (OZ, drill key)", acct, { keeper: { rules, pool, fee: q.suggested_fee! } });
        const { ready } = core.assembleRescue(p.tx, p.sim, pool);
        ready.sign(kp);
        sent("guard.rescue (drill key, --self)", await core.sendAndPoll(chain, ready, "guard.rescue (drill key)"));
      }
    }
    if (!rescue) throw new Error(`no rescue of ${acct} within ${WAIT_S} s`);
    log(`RESCUED ${Math.round((Date.now() - t0) / 1000)} s after ${blend ? "registration" : "the drop"} by ${who(rescue.keeper)}: HF ${core.fmt7(rescue.hfBefore)} -> ${core.fmt7(rescue.hfAfter)}, ${rescue.repaid !== undefined ? `repaid ${core.fmt7(rescue.repaid)}` : `sent ${core.fmt7(rescue.sent)}`} ${debt}, fee ${core.fmt7(rescue.fee)} ${debt}`);
    log(`tx ${txLink(rescue.hash)}`);
    Object.assign(record, {
      rescue: rescue.hash,
      keeper: rescue.keeper,
      hfBefore: core.fmt7(rescue.hfBefore),
      hfAfter: core.fmt7(rescue.hfAfter),
      repaid: rescue.repaid !== undefined ? core.fmt7(rescue.repaid) : undefined,
      fee: core.fmt7(rescue.fee),
    });
    const publicKeeper = listed.some((k) => k.keeper === rescue!.keeper);
    const wanted = arg("--keeper");
    if (wanted && rescue.keeper !== wanted) throw new Error(`rescued by ${who(rescue.keeper)}, not by ${who(wanted)}`);
    if (!publicKeeper && rescue.keeper !== me) throw new Error(`rescued by ${who(rescue.keeper)}, which is not a public keeper`);
    log(publicKeeper ? `a public keeper made the rescue: ${who(rescue.keeper)}` : "the drill key made the rescue (--self): NOT the public-keeper proof");

    // 6. TTL upkeep: the admission a keeper's TTL pass makes (keeper/src/service.ts ttl()), for this account.
    const upkeep = new Set<string>();
    const deps = ttlDependencies([{ view, state: { accounts: { [acct]: {} }, ozRules: { [acct]: rules } } as unknown as State }]);
    const entries = await core.dependencyEntries(chain, deps, { log: (m) => log(`  ${m}`), ozUpkeep: upkeep, ozRules: (p, a) => core.ozRules(chain, me, p, a) });
    const watched = new Set(entries.filter((e) => e.group === "watched").map((e) => e.key.toXDR("base64")));
    const live = await core.ozRuleTtlEntries(chain, acct, rules);
    const missing = live.keys.filter((k) => !watched.has(k.toXDR("base64"))).length;
    if (!upkeep.has(acct) || missing) throw new Error(`a keeper's TTL pass does not take ${acct} into upkeep (${missing} of its rule and policy entries not watched)`);
    const days = (live.liveUntil - live.latestLedger) / core.LEDGERS_PER_DAY;
    record.upkeep = { admitted: true, watched: entries.filter((e) => e.group === "watched").length, ruleDays: Number(days.toFixed(1)) };
    log(`TTL upkeep: a keeper's TTL pass takes ${acct} in: ${record.upkeep.watched} watched entries, its rules and their policy entry among them, live ${days.toFixed(1)} more days`);
  } catch (e) {
    throw new Error(core.describeError(e, namer));
  } finally {
    if (cleanUp) await cleanUp().catch((e) => log(`clean-up repay failed (the drill account keeps its loan): ${explain(e)}`));
    if (!blend) {
      try {
        const cur = await core.lockStatus(chain, st, me);
        if (cur && cur.holder !== me) log(`${cur.holder} holds the oracle lock now: leaving the price to that run`);
        else if (dropped || cur) {
          if (!cur) await lock.acquire();
          await setXlm("0.30");
          await lock.release();
          log("released the oracle lock");
        }
      } catch (e) {
        log(`could not restore XLM $0.30 (a held lock expires by itself within 60 ledgers): ${explain(e)}`);
      }
    }
    if (record.account && out) {
      writeFileSync(out, JSON.stringify({ pool: blend ? "blend" : "demo", ...record }, null, 2) + "\n");
      log(`recorded in ${out} (deployments/testnet.json left alone)`);
    } else if (record.account) {
      const s = loadState()!;
      s.oz ??= { release: core.OZ_RELEASE, deployer: "", txs: {} };
      (s.oz.drill ??= {})[passkey ? (blend ? "passkey-blend" : "passkey") : blend ? "blend" : "demo"] = record;
      saveState(s);
      log("recorded in deployments/testnet.json oz.drill");
    }
  }
}

/** The account through the kit: a new passkey, then the deploy (constructor signers [External(verifier, the passkey)], no policies), paid by the fee key. */
async function deployWithPasskey(kit: ReturnType<typeof passkeyKit>): Promise<{ id: string; hash?: string }> {
  const w = await kit.createWallet("Parachute", "drill:oz --passkey", { autoSubmit: true });
  if (!w.submitResult?.success) throw new Error(`the kit's deploy failed: ${w.submitResult?.error?.message ?? "no result"}`);
  return { id: w.contractId, hash: w.submitResult.hash };
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
