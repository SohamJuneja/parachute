// Rescue drill for the public keeper: proves a running keeper Worker finds a
// new protected account and rescues it.
//
//   node keeper-worker/scripts/drill.ts --status http://127.0.0.1:8787/status \
//        [--trigger http://127.0.0.1:8787/cdn-cgi/local/scheduled] [--keys DIR]
//
// Sends testnet transactions with the admin and user_owner keys from --keys
// (default .keys/): under the shared oracle lock it sets XLM to $0.30, opens
// one protected account as npm run demo does (10,000 XLM, 1,710 PUSD borrowed,
// 400 kept, trigger 1.05, target 1.15, cap 500), sets XLM to $0.245 (HF about
// 1.02) and waits until the keeper's /status reports a rescue of that account.
// --trigger fires a local wrangler dev cron run (/cdn-cgi/local/scheduled,
// https://developers.cloudflare.com/workers/configuration/cron-triggers/);
// without it the drill waits for the deployed Worker's own cron.
// It always sets XLM back to $0.30 and releases the lock.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import * as core from "../../packages/core/src/index.ts";
import type { StaticDeployment } from "../../packages/core/src/index.ts";

const arg = (n: string): string | undefined => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const statusUrl = arg("--status");
if (!statusUrl) throw new Error("--status URL is required");
const trigger = arg("--trigger");
const keys = arg("--keys") ?? join(root, ".keys");
const key = (n: string): Keypair => {
  const f = join(keys, `${n}.json`);
  if (!existsSync(f)) throw new Error(`missing ${f}`);
  return Keypair.fromSecret((JSON.parse(readFileSync(f, "utf8")) as { secret: string }).secret);
};

const st = core.mergeDeployment(JSON.parse(readFileSync(join(root, "deployments", "testnet.json"), "utf8")) as StaticDeployment);
const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
const chain = core.makeChain({ rpcUrl: st.network.rpc, passphrase: st.network.passphrase, explorer: "https://stellar.expert/explorer/testnet", log, print: log });
const { S7, sv, REQ, request } = core;
const XLM = st.assets.xlm!.sac;
const PUSD = st.assets.pusd!.sac;
const pool = st.contracts.pool!;

type Status = { lastRun: string | null; lastRescue: { account: string; hash: string; fee: string; hfBefore: string; hfAfter: string } | null; recentSkips: { account: string; reason: string }[]; lastError: { message: string } | null };
const status = async (): Promise<Status> => (await (await fetch(statusUrl)).json()) as Status;

async function main(): Promise<void> {
  const admin = key("admin");
  const owner = key("user_owner");
  const lock = new core.OracleLock(chain, st, admin, { onWait: (w) => log(`oracle lock held by ${w.holder}, about ${w.secondsLeft}s left; waiting`) });
  await lock.acquire();
  log("took the oracle lock");
  const setXlm = async (price: string) => {
    await lock.renew();
    await core.setPrice(chain, st, admin, XLM, core.parse7(price));
    log(`XLM -> $${price}`);
  };
  try {
    await core.ensureFreshPrices(chain, st, admin, admin.publicKey());
    await setXlm("0.30");
    const salt = core.sha256(`parachute:${st.runId}:keeper-drill:${Date.now().toString(36)}`);
    const dep = await core.deployContract(chain, owner, st.wasm.account!, salt, [sv.bytes(owner.rawPublicKey()), sv.addr(st.contracts.rescue_delegate!)], "deploy drill account");
    const acct = dep.id;
    log(`drill account ${acct}`);
    await chain.server.fundAddress(acct);
    const sign = { custom: { [acct]: core.accountOwnerSigner(chain, owner) } };
    const self3 = [sv.addr(acct), sv.addr(acct), sv.addr(acct)];
    await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.SUPPLY_COLLATERAL, XLM, 10_000n * S7)])], sign);
    await core.invoke(chain, owner, pool, "submit", [...self3, sv.vec([request(REQ.BORROW, PUSD, 1_710n * S7)])], sign);
    await core.invoke(chain, owner, PUSD, "transfer", [sv.addr(acct), sv.addr(owner.publicKey()), sv.i128(1_310n * S7)], sign);
    await core.invoke(chain, owner, st.contracts.guard!, "register", [sv.addr(acct), sv.i128(10_500_000n), sv.i128(11_500_000n), sv.i128(500n * S7)], sign);
    log("opened: 10,000 XLM supplied, 1,710 PUSD borrowed, 400 kept, registered (trigger 1.05, target 1.15, cap 500)");

    await setXlm("0.245");
    const t0 = Date.now();
    for (let attempt = 1; attempt <= 8; attempt++) {
      if (trigger) {
        await fetch(trigger);
        log(`fired a local cron run (${attempt})`);
      }
      await new Promise((r) => setTimeout(r, trigger ? 20_000 : 30_000));
      if (attempt % 3 === 0) await lock.renew();
      const s = await status();
      if (s.lastRescue?.account === acct) {
        const r = s.lastRescue;
        log(`RESCUED by the keeper after ${Math.round((Date.now() - t0) / 1000)} s: HF ${core.fmt7(BigInt(r.hfBefore))} -> ${core.fmt7(BigInt(r.hfAfter))}, fee ${core.fmt7(BigInt(r.fee))} PUSD`);
        log(`tx ${core.txLink(chain, r.hash)}`);
        return;
      }
      const skip = s.recentSkips.find((k) => k.account === acct);
      if (skip) throw new Error(`the keeper skipped the drill account: ${skip.reason}`);
      log(`not yet (last run ${s.lastRun}${s.lastError ? `, last error: ${s.lastError.message}` : ""})`);
    }
    throw new Error("the keeper did not rescue the drill account in time");
  } finally {
    try {
      await setXlm("0.30");
    } catch (e) {
      log(`could not restore XLM $0.30: ${core.describeError(e)}`);
    }
    try {
      await lock.release();
      log("released the oracle lock");
    } catch (e) {
      log(`could not release the oracle lock (it expires by itself at ledger ${lock.expiresLedger}): ${core.describeError(e)}`);
    }
  }
}

main().catch((e) => {
  console.error(core.describeError(e));
  process.exit(1);
});
