// npm run drill:migrate [-- --pool blend] [--out file.json]
//
// Move-a-loan drill: a plain wallet's Blend loan moves into a Parachute
// account with contracts/migrator, then a PUBLIC keeper rescues it. Needs no
// keys: a throwaway friendbot wallet plays the user.
//
// Demo pool (default):
//   1. under the shared oracle lock, XLM $0.30;
//   2. the wallet supplies 10,000 XLM and borrows PUSD to HF 1.05, keeps 15% of
//      it for the reserve and spends the rest (sent back to the issuer), and
//      the drill releases the lock: the move runs as on /protect, with no lock,
//      and before each move transaction waits while another run holds one
//      (core waitForFreeOracle: that run's crash demo may have XLM under the
//      move's 1.01 floor), then plans from chain state read after it;
//   3. deploys its Parachute account; a second key deploys a look-alike (a real
//      Parachute account owned by the wallet, at that key's address) and the
//      drill checks in simulation that the migrator refuses it with
//      NotWalletsAccount (608) but not the wallet's own; prints the estimate, and moves the loan
//      with as many migrator transactions as the planner needs (4 at HF 1.05,
//      then one wallet-only transaction that collects the dust the closing one
//      leaves, packages/core/src/migrate.ts), each planned from chain state
//      read just before it;
//   4. puts the kept PUSD in the account as its reserve and registers with the
//      guard (trigger 1.05, target 1.15, cap = the reserve);
//   5. takes the lock again, drops XLM so the moved loan is at about HF 1.02, releases the lock (while
//      a run holds it the public keepers leave due loans to that run,
//      keeper-state.ts lockDeferral), and waits for the guard's rescue event
//      with a keeper from deployments/public-keeper.json;
//   6. sets XLM back to $0.30 if nobody else has taken the lock meanwhile.
// --pool blend: Blend's own TestnetV2 pool (deployments/testnet.json
// blendTestnetPool). Its oracle is a fixed-price mock (admin-only setters), so
// there is no price drop: the wallet opens at HF 1.04, under the trigger, and
// the public keeper rescues the moved loan once it is registered.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Asset, Keypair, Operation, type Transaction, xdr } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";
import { poolViews } from "../packages/core/src/keeper-run.ts";
import { chain, explain, loadState, log, REQ, request, ROOT, S7, sv, txLink } from "./lib/net.ts";

const arg = (n: string): string | undefined => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const blend = arg("--pool") === "blend";
const out = arg("--out");
const WAIT_S = Number(process.env.DRILL_WAIT_S ?? 420);
const listed = core.publicKeepers(JSON.parse(readFileSync(join(ROOT, "deployments", "public-keeper.json"), "utf8")));
const who = (g: string): string => (core.keeperLabel(listed, g) ? `${core.keeperLabel(listed, g)} (${g})` : g);

async function main(): Promise<void> {
  const st0 = loadState();
  if (!st0) throw new Error("no deployments/testnet.json");
  const view = poolViews(st0).find((v) => (blend ? v.name === "Blend TestnetV2" : v.name === "demo pool"));
  if (!view) throw new Error(blend ? "no blendTestnetPool in deployments/testnet.json" : "no demo pool");
  const st = view.st;
  if (!st.contracts.migrator) throw new Error(`${view.name}: no migrator (npm run deploy:migrator)`);
  const debtCode = st.assets.pusd!.code;
  const links: [string, string][] = [];
  const sent = (label: string, hash: string | undefined) => {
    if (!hash) return;
    links.push([label, hash]);
    log(`  ${label}: ${txLink(hash)}`);
  };
  const health = (a: string) => core.view<bigint>(chain, st.contracts.guard!, "health", [sv.addr(a)]);

  // wallet: two friendbot accounts merged, a trustline for the debt asset
  const user = Keypair.random();
  const extra = Keypair.random();
  await Promise.all([chain.server.fundAddress(user.publicKey()), chain.server.fundAddress(extra.publicKey())]);
  const me = user.publicKey();
  log(`${view.name}: wallet ${me} (friendbot; key not saved)`);
  const debtAsset = new Asset(debtCode, st.assets.pusd!.issuer!);
  const setup = await core.prepareClassic(chain, me, [Operation.accountMerge({ destination: me, source: extra.publicKey() }), Operation.changeTrust({ asset: debtAsset })]);
  setup.sign(user, extra);
  sent(`wallet: merge a second friendbot account, ${debtCode} trustline`, (await core.sendAndPoll(chain, setup, "wallet setup")).hash);
  let lastHash = "";
  const send = async (label: string, tx: Transaction) => {
    tx.sign(user);
    lastHash = Buffer.from(tx.hash()).toString("hex");
    const r = await core.sendAndPoll(chain, tx, label);
    sent(label, r.hash);
    return r;
  };
  const sendPlan = async (p: core.Plan) => {
    const b = p.build;
    const tx = b.kind === "soroban" ? await core.prepareOp(chain, me, b.op, p.title, core.planOpts(b)) : await core.prepareClassic(chain, me, b.ops);
    return send(p.title, tx);
  };

  const lock = blend ? undefined : new core.OracleLock(chain, st, user, { onWait: (w) => log(`oracle lock held by ${w.holder}, about ${w.secondsLeft}s left; waiting`) });
  const setXlm = async (price: bigint) => {
    await lock!.renew();
    sent(`XLM -> $${core.fmt7(price)}`, (await core.setPrice(chain, st, user, st.assets.xlm!.sac, price)).hash);
  };
  let dropped = false;
  const result: Record<string, unknown> = { pool: view.name, at: new Date().toISOString(), wallet: me };
  try {
    if (lock) {
      await lock.acquire();
      log("took the oracle lock");
      await setXlm(3_000_000n);
      await core.setPrice(chain, st, user, st.assets.pusd!.sac, core.PUSD_PRICE);
    }

    // ---------- 1. the plain wallet loan ----------
    const collateral = (blend ? 2_000n : 10_000n) * S7;
    const hfOpen = blend ? 10_400_000n : 10_500_000n;
    const m = await core.readMarketView(chain, st);
    const borrow = core.borrowFor(collateral, hfOpen, m) + S7; // whole units, then one more so HF lands just under hfOpen
    const open = Operation.invokeContractFunction({
      contract: st.contracts.pool!,
      function: "submit",
      args: [sv.addr(me), sv.addr(me), sv.addr(me), sv.vec([request(REQ.SUPPLY_COLLATERAL, st.assets.xlm!.sac, collateral), request(REQ.BORROW, st.assets.pusd!.sac, borrow)])],
    });
    await send(`wallet: supply ${core.fmt7(collateral)} XLM, borrow ${core.fmt7(borrow)} ${debtCode}`, await core.prepareOp(chain, me, open, "open wallet loan"));
    const reserve = ((borrow * 15n) / 100n / S7) * S7;
    const spend = await core.prepareClassic(chain, me, [Operation.payment({ destination: st.assets.pusd!.issuer!, asset: debtAsset, amount: core.fmt7(borrow - reserve) })]);
    await send(`wallet: spends ${core.fmt7(borrow - reserve)} ${debtCode} (keeps ${core.fmt7(reserve)} for the reserve)`, spend);
    const s0 = await core.readMigrateState(chain, st, me, core.protectAccountId(chain, me, 0));
    log(`plain wallet loan: ${core.fmt7(s0.book.wc)} XLM, ${core.fmt7(s0.book.wd)} ${debtCode}, HF ${core.fmt7(s0.walletHf)}`);
    result.walletLoan = { collateral: core.fmt7(s0.book.wc), debt: core.fmt7(s0.book.wd), hf: core.fmt7(s0.walletHf) };
    if (lock) {
      await lock.release();
      log("released the oracle lock: the move takes none, it waits out other runs' locks");
    }

    // ---------- 2. account, estimate, move ----------
    const acct = core.protectAccountId(chain, me, 0);
    await sendPlan(core.deployPlan(st, me, 0));
    result.account = acct;
    result.lookAlike = await lookAlikeProbe(st, me, acct, sent);
    const s1 = await core.readMigrateState(chain, st, me, acct);
    const est = await core.estimateMigration(chain, st, s1);
    log(`estimate: ${est.text}`);
    result.estimate = { txs: est.txs.length, steps: est.txs.map((t) => t.steps.length), totalFeeXlm: core.fmt7(est.totalFee) };
    const moves: Record<string, unknown>[] = [];
    let fees = 0n;
    const retries: Record<string, unknown>[] = [];
    const lockWaits: Record<string, unknown>[] = [];
    // before a move transaction on the demo pool: wait while another run holds the oracle lock
    const waitForCrashDemo = async (n: number): Promise<boolean> => {
      if (!lock) return false;
      let told = false;
      const waited = await core.waitForFreeOracle(chain, st, me, {
        self: [me],
        onWait: (w) => {
          if (!told || w.secondsLeft % 30 === 0) log(`    waiting for another visitor's crash demo, about ${w.secondsLeft} s (${w.holder} holds the oracle lock)`);
          told = true;
        },
      });
      if (waited > 0) {
        log(`    the oracle is free again after ${Math.round(waited / 1000)} s: planning from fresh chain state`);
        lockWaits.push({ n, seconds: Math.round(waited / 1000) });
      }
      return waited > 0;
    };
    for (let n = 1, failures = 0, at = 0, lockRetries = 0; n <= 12; n++) {
      if (n !== at) [at, failures] = [n, 0];
      await waitForCrashDemo(n);
      const next = await core.nextMigrateTx(chain, st, me, acct, n);
      if (!next) break;
      const what =
        next.tx.kind === "collect"
          ? "the wallet collects its dust (no migrator call)"
          : next.tx.kind === "cancel-auction"
            ? `cancels Blend's liquidation auction on the ${next.tx.auctionOf}`
            : next.tx.end.wd === 0n
              ? "closes the wallet's loan"
              : "a chunk";
      log(`${next.plan.title}: ${next.tx.steps.length} steps, ${what} (wallet HF ${next.state.book.wd === 0n ? "no debt" : core.fmt7(next.state.walletHf)})`);
      let r: Awaited<ReturnType<typeof sendPlan>>;
      try {
        r = await sendPlan(next.plan);
      } catch (e) {
        const msg = explain(e);
        // another run took the lock between our check and the ledger: its price, not ours, failed the move
        const held = lock && e instanceof core.TxFailed ? await core.lockStatus(chain, st, me).catch(() => undefined) : undefined;
        if (held && held.holder !== me && ++lockRetries <= 5) {
          log(`    failed and reverted whole, nothing moved (${msg.slice(0, 120)}); ${held.holder} took the oracle lock meanwhile`);
          retries.push({ n, error: msg, lockHeldBy: held.holder });
          n--;
          continue;
        }
        if (e instanceof core.TxNotFound || e instanceof core.RpcFailure) {
          // the result is unknown: read the chain and go on from what it shows
          const o = await core.moveOutcome(chain, lastHash, next.state, () => core.readMigrateState(chain, st, me, acct), next.tx);
          log(`    no result (${msg.slice(0, 120)}). ${o.text}`);
          retries.push({ n, error: msg, unknown: true, landed: o.landed, from: o.from });
          if (o.landed || ++failures <= 3) {
            if (!o.landed) n--;
            continue;
          }
          throw e;
        }
        // Resend only what the ledger can change (core retryableTxFailure: a footprint or instruction
        // count that held in simulation, a sequence or time bound); a contract's refusal by code
        // (migrator EndHfTooLow 606, Blend AuctionInProgress 1212) would fail again.
        if (!core.retryableTxFailure(e) || ++failures > 3) throw e;
        log(`    failed and reverted whole, nothing moved (${msg.slice(0, 160)}); planning it again from chain state`);
        retries.push({ n, error: msg });
        n--;
        continue;
      }
      fees += BigInt(r.feeCharged);
      const [hw, ha] = await Promise.all([next.tx.end.wd === 0n ? Promise.resolve(null) : health(me), health(acct)]);
      log(`    after: wallet HF ${hw === null ? "no debt" : core.fmt7(BigInt(hw))}, account HF ${core.fmt7(BigInt(ha))}, fee ${core.fmt7(BigInt(r.feeCharged))} XLM`);
      moves.push({ tx: r.hash, steps: next.tx.steps.length, kind: next.tx.kind !== "migrate" ? next.tx.kind : next.tx.end.wd === 0n ? "closing" : "chunk", walletHf: hw === null ? "no debt" : core.fmt7(BigInt(hw)), accountHf: core.fmt7(BigInt(ha)), fee: core.fmt7(BigInt(r.feeCharged)) });
    }
    const s2 = await core.readMigrateState(chain, st, me, acct);
    if (s2.book.wc !== 0n || s2.book.wd !== 0n) throw new Error("the wallet still has a loan after the move");
    log(`moved in ${moves.length} transactions, fees ${core.fmt7(fees)} XLM (estimate ${core.fmt7(est.totalFee)}): account ${core.fmt7(s2.book.ac)} XLM, ${core.fmt7(s2.book.ad)} ${debtCode}`);
    const migBal = await Promise.all([st.assets.xlm!.sac, st.assets.pusd!.sac].map((t) => core.view<bigint>(chain, t, "balance", [sv.addr(st.contracts.migrator!)])));
    log(`migrator balances: ${migBal.map((b) => core.fmt7(BigInt(b))).join(" XLM, ")} ${debtCode}`);
    result.moves = moves;
    result.retries = retries;
    result.lockWaits = lockWaits;
    result.feesXlm = core.fmt7(fees);
    result.migratorBalances = migBal.map((b) => String(b));

    // ---------- 3. reserve and protection ----------
    await sendPlan(core.reservePlan(st, me, acct, reserve));
    await sendPlan(core.registerPlan(st, me, acct, { trigger: 10_500_000n, target: 11_500_000n, cap: reserve }, false));
    const hfReg = BigInt(await health(acct));
    log(`registered: trigger 1.05, target 1.15, cap ${core.fmt7(reserve)} ${debtCode}; HF ${core.fmt7(hfReg)}`);

    // ---------- 4. the drop, and a public keeper ----------
    const from = (await chain.server.getLatestLedger()).sequence;
    if (lock) {
      await lock.acquire();
      log("took the oracle lock again for the drop");
      await setXlm(3_000_000n);
      const price = (3_000_000n * 10_200_000n) / BigInt(await health(acct)); // HF about 1.02
      await setXlm(price);
      dropped = true;
      log(`HF now ${core.fmt7(BigInt(await health(acct)))}`);
      await lock.release();
      log("released the oracle lock: the public keepers are on their own now");
    } else log(`no price drop on ${view.name} (fixed oracle): HF ${core.fmt7(hfReg)} is already under the trigger`);
    const t0 = Date.now();
    while (Date.now() - t0 < WAIT_S * 1000) {
      await new Promise((r) => setTimeout(r, 10_000));
      const { lines } = await core.rescueHistory(chain, st, acct, from);
      const r = lines.at(-1);
      if (r) {
        const secs = Math.round((Date.now() - t0) / 1000);
        log(`RESCUED ${secs} s after ${lock ? "the drop" : "registration"} by ${who(r.keeper)}: HF ${core.fmt7(r.hfBefore)} -> ${core.fmt7(r.hfAfter)}, fee ${core.fmt7(r.fee)} ${debtCode}`);
        sent(`rescue by ${core.keeperLabel(listed, r.keeper) ?? r.keeper}`, r.hash);
        if (!listed.some((k) => k.keeper === r.keeper)) throw new Error(`rescued by ${who(r.keeper)}, not a public keeper`);
        result.rescue = { tx: r.hash, keeper: r.keeper, keeperName: core.keeperLabel(listed, r.keeper), seconds: secs, hfBefore: core.fmt7(r.hfBefore), hfAfter: core.fmt7(r.hfAfter), fee: core.fmt7(r.fee) };
        return;
      }
      log(`not rescued yet (${Math.round((Date.now() - t0) / 1000)} s, HF ${core.fmt7(BigInt(await health(acct).catch(() => 0n)))})`);
    }
    throw new Error(`no rescue of ${acct} within ${WAIT_S} s`);
  } finally {
    if (lock) {
      try {
        const cur = await core.lockStatus(chain, st, me);
        if (cur && cur.holder !== me) log(`${cur.holder} holds the oracle lock now: leaving the price to that run`);
        else if (dropped || cur) {
          if (!cur) await lock.acquire();
          await setXlm(3_000_000n);
          await lock.release();
          log("XLM back to $0.30; released the oracle lock");
        }
      } catch (e) {
        log(`could not restore XLM $0.30 (a held lock expires by itself): ${explain(e)}`);
      }
    }
    console.log("\ntransactions:");
    for (const [l, h] of links) console.log(`  ${l}: ${txLink(h)}`);
    result.links = links.map(([label, hash]) => ({ label, tx: hash, url: txLink(hash) }));
    if (out) writeFileSync(out, JSON.stringify(result, null, 2) + "\n");
  }
}

// The phishing case: someone else deploys a genuine Parachute account whose
// owner is this wallet (so owner() passes) and gets the wallet to move its loan
// there. The migrator must refuse it by address, NotWalletsAccount (608), before
// calling it. Recording-mode simulation only, with an empty step list (the check
// runs before the steps are read); the real account and salt are simulated too,
// and must get past that check.
async function lookAlikeProbe(st: core.Deployment, me: string, acct: string, sent: (l: string, h?: string) => void): Promise<Record<string, unknown>> {
  const attacker = Keypair.random();
  await chain.server.fundAddress(attacker.publicKey());
  const salt = core.protectSalt(0);
  const deploy = Operation.createCustomContract({
    address: new Address(attacker.publicKey()),
    wasmHash: Buffer.from(st.wasm.account!, "hex"),
    salt: Buffer.from(salt),
    constructorArgs: [sv.addr(me), sv.addr(attacker.publicKey())],
  });
  const tx = await core.prepareOp(chain, attacker.publicKey(), deploy, "look-alike account");
  tx.sign(attacker);
  const r = await core.sendAndPoll(chain, tx, "look-alike account");
  sent("probe: another key deploys a Parachute account owned by the wallet", r.hash);
  const fake = core.protectAccountId(chain, attacker.publicKey(), 0);
  const owner = await core.view<string>(chain, fake, "owner", []);
  if (owner !== me) throw new Error(`look-alike ${fake}: owner() is ${owner}, expected the wallet`);
  const attempt = async (account: string): Promise<string> => {
    const op = Operation.invokeContractFunction({
      contract: st.contracts.migrator!,
      function: "migrate",
      args: [sv.addr(me), sv.addr(account), sv.bytes(salt), sv.addr(st.assets.xlm!.sac), sv.i128(0n), sv.vec([]), xdr.ScVal.scvVoid(), sv.i128(core.MIGRATE_FLOOR)],
    });
    try {
      await core.prepareOp(chain, me, op, "probe");
      return "passed simulation";
    } catch (e) {
      return explain(e);
    }
  };
  const [onFake, onReal] = await Promise.all([attempt(fake), attempt(acct)]);
  log(`probe: look-alike ${fake} (owner() is the wallet): ${onFake.slice(0, 160)}`);
  log(`probe: the wallet's own account, same call: ${onReal.slice(0, 160)}`);
  if (!/NotWalletsAccount|#608\b/.test(onFake)) throw new Error(`the migrator did not refuse the look-alike account: ${onFake}`);
  if (/NotWalletsAccount|#608\b/.test(onReal)) throw new Error(`the migrator refused the wallet's own account: ${onReal}`);
  return { account: fake, deployer: attacker.publicKey(), owner, fake: onFake, real: onReal };
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
