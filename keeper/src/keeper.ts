// Parachute keeper.
//
//   npm run keeper -- --once     one pass over the protected accounts
//   npm run keeper -- --watch    a pass on every new ledger
//
// For each account with a rescue delegate in deployments/testnet.json:
// guard.health; if HF < the account's trigger, guard.quote and then
// guard.rescue(account, keeper, needed_amount, suggested_fee), authorized for
// the account through its rescue delegate (CAP-71 delegated auth):
//   a) simulate in a recording auth mode with the keeper as source
//   b) wrap the account's recorded entries with buildWithDelegatesEntry
//      (rescue_delegate attached, Void signatures, validUntil = latest + 60)
//   c) re-simulate in enforce mode, assemble, sign as the keeper, submit, poll
//
// SDK references (@stellar/stellar-sdk 17.4.0, lib/esm/): buildWithDelegatesEntry
// base/auth.d.ts:290-314; simulateTransaction authMode rpc/server.d.ts:681-732;
// assembleTransaction keeps supplied auth rpc/transaction.js:80-87.

import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  buildWithDelegatesEntry,
  Contract,
  type Keypair,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { ensureFreshPrices } from "../../scripts/lib/demo.ts";
import {
  accountExists,
  classic,
  type Deployment,
  fmt7,
  loadKey,
  loadState,
  log,
  PASSPHRASE,
  read,
  sendAndPoll,
  server,
  sv,
  TxFailed,
  txLink,
} from "../../scripts/lib/net.ts";
import { ErrorNamer, fmtErrors, hostMessages } from "./errors.ts";

const VALID_FOR_LEDGERS = 60;
const PRICE_CHECK_EVERY_MS = 10 * 60 * 1000;

type AccountConfig = { trigger: bigint; target: bigint; cap: bigint };
type Quote = {
  hf: bigint;
  needed_amount: bigint;
  amount: bigint;
  fee_bps: bigint;
  max_fee: bigint;
  suggested_fee: bigint;
  hf_after: bigint;
};
type Report = { hf_before: bigint; hf_after: bigint; repaid: bigint; fee_bps: bigint; fee: bigint };

class Keeper {
  readonly namer: ErrorNamer;
  readonly st: Deployment;
  readonly kp: Keypair;
  readonly me: string;

  constructor(st: Deployment, kp: Keypair) {
    this.st = st;
    this.kp = kp;
    this.me = kp.publicKey();
    this.namer = new ErrorNamer(st);
  }

  private read<T>(contract: string, method: string, args: xdr.ScVal[]): Promise<T> {
    return read<T>(this.me, contract, method, args);
  }

  private pusdBalance(addr: string): Promise<bigint> {
    return this.read<bigint>(this.st.assets.pusd!.sac, "balance", [sv.addr(addr)]);
  }

  /** The fee is paid in PUSD to the keeper's G account, which needs a trustline
   *  (SAC TrustlineMissingError 13 otherwise). */
  async ensureTrustline(): Promise<void> {
    const pusd = new Asset(this.st.assets.pusd!.code, this.st.assets.pusd!.issuer!);
    try {
      await this.pusdBalance(this.me);
    } catch {
      const r = await classic(this.kp, [Operation.changeTrust({ asset: pusd })], "keeper PUSD trustline");
      log(`keeper PUSD trustline created: ${txLink(r.hash)}`);
    }
  }

  async pass(): Promise<void> {
    for (const [name, u] of Object.entries(this.st.users)) {
      if (!u.delegate) continue;
      const guard = this.st.contracts.guard!;
      const cfg = await this.read<AccountConfig | undefined>(guard, "account_config", [sv.addr(u.account)]);
      if (!cfg) {
        log(`${name}: not registered with the guard, skipped`);
        continue;
      }
      const hf = await this.read<bigint>(guard, "health", [sv.addr(u.account)]);
      if (hf >= cfg.trigger) {
        log(`${name}: HF ${fmt7(hf)} >= trigger ${fmt7(cfg.trigger)}, healthy, nothing to do`);
        continue;
      }
      log(`${name}: HF ${fmt7(hf)} < trigger ${fmt7(cfg.trigger)}, rescuing`);
      try {
        await this.rescue(name, u.account, u.delegate);
      } catch (e) {
        log(`${name}: rescue FAILED: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  private async rescue(name: string, account: string, delegate: string): Promise<void> {
    const guard = this.st.contracts.guard!;
    const q = await this.read<Quote>(guard, "quote", [sv.addr(account)]);
    log(
      `  quote: hf ${fmt7(q.hf)} needed ${fmt7(q.needed_amount)} amount ${fmt7(q.amount)} ` +
        `fee_bps ${q.fee_bps} max_fee ${fmt7(q.max_fee)} suggested_fee ${fmt7(q.suggested_fee)} hf_after ${fmt7(q.hf_after)}`,
    );
    let amount = q.needed_amount;
    if (amount > q.amount) {
      // needed exceeds the cap or what the account can afford; suggested_fee is for q.amount.
      log(`  needed ${fmt7(amount)} is above the quoted amount ${fmt7(q.amount)} (cap or balance): using the quoted amount`);
      amount = q.amount;
    }
    const fee = q.suggested_fee;
    const keeperBefore = await this.pusdBalance(this.me);
    const xlmBefore = await this.read<bigint>(this.st.assets.xlm!.sac, "balance", [sv.addr(this.me)]);

    const op = new Contract(guard).call("rescue", sv.addr(account), sv.addr(this.me), sv.i128(amount), sv.i128(fee));
    const seq = (await server.getAccount(this.me)).sequenceNumber();
    const build = (o: xdr.Operation) =>
      new TransactionBuilder(new Account(this.me, seq), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
        .addOperation(o)
        .setTimeout(120)
        .build();
    const tx = build(op);

    // a) recording simulation. The account's auth is not rooted at the tx's root
    // call (guard.rescue): its two trees start at pool.submit and pusd.transfer,
    // both called by the guard. Plain "record" refuses that on testnet with
    // Error(Auth, InvalidAction): "[recording authorization only] encountered
    // authorization not tied to the root contract invocation for an address. Use
    // `require_auth()` in the top invocation or enable non-root authorization."
    // So the keeper records with "record_allow_nonroot".
    const mode: rpc.Api.SimulationAuthMode = "record_allow_nonroot";
    const sim = await server.simulateTransaction(tx, undefined, mode);
    if (rpc.Api.isSimulationError(sim)) throw this.simFailure(`${mode} simulation`, sim);
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`${mode} simulation: no result`);

    // b) wrap the account's entries with the rescue delegate attached.
    const entries = sim.result.auth;
    const validUntil = sim.latestLedger + VALID_FOR_LEDGERS;
    const isAccount = (e: xdr.SorobanAuthorizationEntry) =>
      e.credentials.type !== "sorobanCredentialsSourceAccount" &&
      Address.fromScAddress((e.credentials.value as xdr.SorobanAddressCredentials).address).toString() === account;
    const mine = entries.filter(isAccount);
    const other = entries.filter((e) => !isAccount(e) && e.credentials.type !== "sorobanCredentialsSourceAccount");
    log(`  ${mode}: ${entries.length} auth entries, ${mine.length} for the account`);
    for (const e of mine) log(`    ${e.credentials.type}: ${describe(e.rootInvocation)}`);
    if (other.length) throw new Error(`unexpected auth entries for other addresses: ${other.length}`);
    const expected = fee > 0n ? 2 : 1;
    if (mine.length !== expected) throw new Error(`expected ${expected} account entries, got ${mine.length}`);
    const wrapped = mine.map((entry) =>
      buildWithDelegatesEntry({ entry, validUntilLedgerSeq: validUntil, delegates: [{ address: delegate }] }),
    );
    const auth = entries.map((e) => (isAccount(e) ? wrapped[mine.indexOf(e)]! : e));

    // c) enforce-mode simulation with the delegated entries, then submit.
    const func = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
    const tx2 = build(Operation.invokeHostFunction({ func, auth }));
    const sim2 = await server.simulateTransaction(tx2, undefined, "enforce");
    if (rpc.Api.isSimulationError(sim2)) throw this.simFailure("enforce simulation", sim2);
    if (!rpc.Api.isSimulationSuccess(sim2)) throw new Error("enforce simulation: needs restore");
    const ready = rpc.assembleTransaction(tx2, sim2).build();
    ready.sign(this.kp);

    let sent;
    try {
      sent = await sendAndPoll(ready, `rescue ${name}`);
    } catch (e) {
      if (e instanceof TxFailed) {
        const msgs = hostMessages(e.events).map((m) => `\n    host: ${m}`).join("");
        throw new Error(`${e.message}: ${fmtErrors(this.namer.fromEvents(e.events))}${msgs}`);
      }
      throw e;
    }
    const report = scValToNative(sent.ret!) as Report;
    const keeperAfter = await this.pusdBalance(this.me);
    const xlmAfter = await this.read<bigint>(this.st.assets.xlm!.sac, "balance", [sv.addr(this.me)]);
    const hfNow = await this.read<bigint>(guard, "health", [sv.addr(account)]);
    console.log(`  before: HF ${fmt7(report.hf_before)}  keeper PUSD ${fmt7(keeperBefore)}`);
    console.log(
      `  after:  HF ${fmt7(report.hf_after)} (live ${fmt7(hfNow)})  repaid ${fmt7(report.repaid)} PUSD  ` +
        `fee ${fmt7(report.fee)} PUSD (${report.fee_bps} bps)  keeper PUSD ${fmt7(keeperAfter)} ` +
        `(+${fmt7(keeperAfter - keeperBefore)}), keeper XLM ${fmt7(xlmAfter - xlmBefore)} (network fee ${fmt7(BigInt(sent.feeCharged))})`,
    );
    console.log(`  tx ${sent.hash}  ${txLink(sent.hash)}`);
  }

  private simFailure(what: string, sim: rpc.Api.SimulateTransactionErrorResponse): Error {
    const events = sim.events ?? [];
    const named = [...this.namer.fromEvents(events), ...this.namer.fromText(sim.error)];
    const msgs = hostMessages(events).map((m) => `\n    host: ${m}`).join("");
    return new Error(`${what} failed: ${firstLine(sim.error)}: ${fmtErrors(named)}${msgs}`);
  }
}

function firstLine(s: string): string {
  return s.split("\n").find((l) => l.trim())?.trim() ?? s;
}

function describe(inv: xdr.SorobanAuthorizedInvocation): string {
  const f = inv.function;
  let head: string = f.type;
  if (f.type === "sorobanAuthorizedFunctionTypeContractFn") {
    const a = f.value;
    const args = a.args.map((v) => short(scValToNative(v)));
    head = `${Address.fromScAddress(a.contractAddress).toString().slice(0, 6)}.${a.functionName.toString()}(${args.join(", ")})`;
  }
  const subs = inv.subInvocations.map(describe);
  return subs.length ? `${head} -> [${subs.join("; ")}]` : head;
}

function short(v: unknown): string {
  if (typeof v === "string" && /^[CG][A-Z2-7]{55}$/.test(v)) return v.slice(0, 6);
  if (typeof v === "bigint") return fmt7(v);
  if (Array.isArray(v)) return `[${v.map(short).join(", ")}]`;
  if (v && typeof v === "object") return `{${Object.entries(v).map(([k, x]) => `${k}: ${short(x)}`).join(", ")}}`;
  return String(v);
}

async function main(): Promise<void> {
  const once = process.argv.includes("--once");
  const watch = process.argv.includes("--watch");
  if (once === watch) throw new Error("usage: npm run keeper -- --once | --watch");
  const st = loadState();
  if (!st?.contracts.guard) throw new Error("no deployments/testnet.json: run npm run setup:testnet first");
  const kp = loadKey("keeper");
  if (!kp || !(await accountExists(kp.publicKey()))) throw new Error("no funded .keys/keeper.json: run npm run setup:testnet");

  const k = new Keeper(st, kp);
  log(`keeper ${kp.publicKey()}`);
  await ensureFreshPrices(st, kp);
  await k.ensureTrustline();

  if (once) {
    await k.pass();
    return;
  }
  let last = 0;
  let lastPriceCheck = Date.now();
  for (;;) {
    try {
      const seq = (await server.getLatestLedger()).sequence;
      if (seq > last) {
        last = seq;
        if (Date.now() - lastPriceCheck > PRICE_CHECK_EVERY_MS) {
          await ensureFreshPrices(st, kp);
          lastPriceCheck = Date.now();
        }
        await k.pass();
      }
    } catch (e) {
      log(`pass failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
