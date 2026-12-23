// State and actions for /protect: open a protected loan with your own wallet
// (or a test key), then watch and manage it.
//
// Each action is one transaction with the signer as its source. The page
// prepares it (simulate, add the owner path, re-simulate in enforce mode,
// assemble), shows a readback decoded from that exact transaction, and only
// then asks for the one signature. Contract IDs come from
// deployments/testnet.json at build time.

import {
  type Chain,
  crashDrill,
  deployPlan,
  describeError,
  ensureFreshPrices,
  ErrorNamer,
  findProtectAccounts,
  fundPlan,
  type Loan,
  makeChain,
  mergeDeployment,
  namesFor,
  openPlan,
  pausePlan,
  type Plan,
  prepareClassic,
  prepareOp,
  protectAccountId,
  type Readback,
  readback,
  readLoan,
  registerPlan,
  repayPlan,
  type RescueLine,
  rescueHistory,
  sendAndPoll,
  type Settings,
  type StaticDeployment,
  trustlinePlan,
  txLink,
  withdrawPlan,
} from "@parachute/core";
import { Keypair, Networks, type Transaction } from "@stellar/stellar-sdk";
import deploymentJson from "../../../deployments/testnet.json";
import { connectWallet, type Signer, testKey, testKeySigner, walletError } from "./wallet.ts";

export const st = mergeDeployment(deploymentJson as StaticDeployment);
export const EXPLORER = "https://stellar.expert/explorer/testnet";

export type Stage = "connect" | "deploy" | "fund" | "open" | "protect" | "dashboard";
export type LogKind = "tx" | "info" | "warn" | "error";
export type LogEntry = { id: number; at: number; kind: LogKind; text: string; hash?: string };
export type Pending = { plan: Plan; tx: Transaction; rb: Readback; preparedAt: number };

export type ProtectState = {
  signer: { kind: Signer["kind"]; address: string; label: string } | null;
  /** the signer's G account exists on testnet */
  ownerFunded: boolean;
  slot: number;
  accounts: { index: number; id: string }[];
  account: string | null;
  loan: Loan | null;
  history: RescueLine[];
  historyState: "idle" | "scanning" | "ready";
  pending: Pending | null;
  busy: string | null;
  log: LogEntry[];
  error: string | null;
  drill: boolean;
};

const initial = (): ProtectState => ({
  signer: null,
  ownerFunded: false,
  slot: 0,
  accounts: [],
  account: null,
  loan: null,
  history: [],
  historyState: "idle",
  pending: null,
  busy: null,
  log: [],
  error: null,
  drill: false,
});

/** The stage the visitor is at, from what is on chain. */
export function stageOf(s: ProtectState): Stage {
  if (!s.signer) return "connect";
  if (!s.account) return "deploy";
  const l = s.loan;
  if (!l) return "deploy";
  if (l.collateralXlm === 0n && l.debtPusd === 0n && !l.config) return l.accountXlm > 0n ? "open" : "fund";
  if (!l.config) return "protect";
  return "dashboard";
}

/** A prepared transaction older than this is rebuilt before signing (its time bounds are 300 s). */
const MAX_PENDING_AGE_MS = 240_000;
const HELPER_KEY = "parachute.protect.helper";
const startKey = (account: string) => `parachute.protect.start.${account}`;
/** Testnet RPC keeps about 7 days (120,960 ledgers at 5 s). */
const RETENTION = 120_000;

export class ProtectSession {
  private state: ProtectState = initial();
  private readonly listeners = new Set<(s: ProtectState) => void>();
  private nextLogId = 1;
  readonly chain: Chain;
  private signer: Signer | null = null;
  private namer = new ErrorNamer(st);
  private historyFrom: number | null = null;
  private loanQueue: Promise<void> = Promise.resolve();

  constructor() {
    this.chain = makeChain({
      rpcUrl: st.network.rpc,
      passphrase: Networks.TESTNET,
      explorer: EXPLORER,
      log: (m) => console.info(`[protect] ${m}`),
      print: (m) => console.info(`[protect] ${m}`),
      warn: (m) => this.push("warn", `Network hiccup, retrying: ${m}`),
    });
  }

  get snapshot(): ProtectState {
    return this.state;
  }
  subscribe(fn: (s: ProtectState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private set(patch: Partial<ProtectState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn(this.state);
  }
  private push(kind: LogKind, text: string, hash?: string): void {
    this.set({ log: [...this.state.log, { id: this.nextLogId++, at: Date.now(), kind, text, hash }] });
  }
  txUrl(hash: string): string {
    return txLink(this.chain, hash);
  }
  describe(e: unknown): string {
    return walletError(e) ?? describeError(e, this.namer);
  }

  private async guarded(busy: string, f: () => Promise<void>): Promise<void> {
    if (this.state.busy) return;
    this.set({ busy, error: null });
    try {
      await f();
    } catch (e) {
      const msg = this.describe(e);
      this.push("error", `${busy.replace(/\.\.\.$/, "")} failed: ${msg}`);
      this.set({ error: msg });
      console.warn(`[protect] ${busy}`, e);
    } finally {
      this.set({ busy: null });
    }
  }

  // ---------- who signs ----------

  useTestKey(fresh = false): Promise<void> {
    return this.guarded("Setting up the test key...", async () => {
      const kp = testKey(fresh);
      await this.adopt(testKeySigner(kp));
      if (!this.state.ownerFunded) {
        const f = await this.chain.server.fundAddress(kp.publicKey());
        this.push("tx", "Friendbot funded your test key with 10,000 testnet XLM.", f.txHash);
        this.set({ ownerFunded: true });
      }
    });
  }

  connect(): Promise<void> {
    return this.guarded("Connecting your wallet...", async () => {
      const s = await connectWallet();
      await this.adopt(s);
      if (!this.state.ownerFunded) this.push("warn", `${short(s.address)} does not exist on testnet yet. Fund it with friendbot first (the button below, or in ${s.label}).`);
    });
  }

  fundOwner(): Promise<void> {
    return this.guarded("Funding your wallet with friendbot...", async () => {
      const a = this.state.signer!.address;
      const f = await this.chain.server.fundAddress(a);
      this.push("tx", `Friendbot funded ${short(a)} with 10,000 testnet XLM.`, f.txHash);
      this.set({ ownerFunded: true });
      await this.refreshLoan();
    });
  }

  async disconnect(): Promise<void> {
    await this.signer?.disconnect().catch(() => undefined);
    this.signer = null;
    this.historyFrom = null;
    this.set({ ...initial(), log: this.state.log });
  }

  private async adopt(s: Signer): Promise<void> {
    this.signer = s;
    this.namer = new ErrorNamer(st);
    const exists = await this.chain.server.getAccount(s.address).then(() => true, () => false);
    this.set({ signer: { kind: s.kind, address: s.address, label: s.label }, ownerFunded: exists });
    this.push("info", `${s.kind === "testkey" ? "Using a test key" : `Connected ${s.label}`}: ${short(s.address)}.`);
    const accounts = exists ? await findProtectAccounts(this.chain, s.address) : [];
    const last = accounts.at(-1);
    this.set({ accounts, slot: last ? last.index : 0, account: last ? last.id : null, loan: null, history: [], historyState: "idle" });
    if (last) {
      this.push("info", `Found your Parachute account ${short(last.id)} (slot ${last.index}).`);
      this.namer.addAccount(last.id, "your account");
      await this.refreshLoan();
      void this.refreshHistory();
    }
  }

  /** Start over in the next slot: a new account and a new loan, the old one stays as it is. */
  openAnother(): void {
    this.historyFrom = null;
    this.set({ slot: this.state.accounts.length, account: null, loan: null, history: [], historyState: "idle" });
  }

  // ---------- reads ----------

  /** Serialized: each call reads after the previous one finished, so a caller always sees state from after its own action. */
  refreshLoan(): Promise<void> {
    const run = this.loanQueue.then(async () => {
      const a = this.state.account;
      if (!a) return;
      try {
        const loan = await readLoan(this.chain, st, a);
        if (this.state.account === a) this.set({ loan });
      } catch (e) {
        console.warn("[protect] refresh", e);
      }
    });
    this.loanQueue = run;
    return run;
  }

  async refreshHistory(): Promise<void> {
    const a = this.state.account;
    if (!a || this.state.historyState === "scanning") return;
    this.set({ historyState: "scanning" });
    try {
      if (this.historyFrom === null) {
        const saved = Number(localStorage.getItem(startKey(a)) ?? "0");
        const latest = (await this.chain.server.getLatestLedger()).sequence;
        this.historyFrom = saved > 0 ? saved : Math.max(1, latest - RETENTION);
      }
      const r = await rescueHistory(this.chain, st, a, this.historyFrom);
      const known = new Set(this.state.history.map((l) => l.hash));
      const fresh = r.lines.filter((l) => !known.has(l.hash));
      this.historyFrom = r.nextLedger;
      this.set({ history: [...fresh, ...this.state.history].sort((x, y) => y.ledger - x.ledger), historyState: "ready" });
    } catch (e) {
      console.warn("[protect] history", e);
      this.set({ historyState: "ready" });
    }
  }

  // ---------- actions: prepare, read back, sign once ----------

  private owner(): string {
    return this.state.signer!.address;
  }
  private acct(): string {
    return this.state.account!;
  }

  propose(plan: Plan): Promise<void> {
    return this.guarded("Preparing the transaction...", async () => {
      if (plan.id === "open") await this.freshPrices();
      const tx =
        plan.build.kind === "soroban"
          ? await prepareOp(this.chain, this.owner(), plan.build.op, plan.title, { owners: plan.build.owners })
          : await prepareClassic(this.chain, this.owner(), plan.build.ops);
      const names = namesFor(st, { [this.owner()]: `your ${this.state.signer!.kind === "testkey" ? "test key" : "wallet"} (${short(this.owner())})` });
      const acct = this.state.account ?? (plan.id === "deploy" ? protectAccountId(this.chain, this.owner(), this.state.slot) : null);
      if (acct) names[acct] = `your Parachute account (${short(acct)})`;
      this.set({ pending: { plan, tx, rb: readback(tx, st, names), preparedAt: Date.now() } });
    });
  }

  cancel(): void {
    this.set({ pending: null });
  }

  confirm(): Promise<void> {
    const p = this.state.pending;
    if (!p) return Promise.resolve();
    if (Date.now() - p.preparedAt > MAX_PENDING_AGE_MS) {
      this.push("info", "That transaction was prepared over 4 minutes ago: rebuilt it. Check the readback again and sign.");
      this.set({ pending: null });
      return this.propose(p.plan);
    }
    return this.guarded(`Waiting for your ${this.state.signer!.label} signature...`, async () => {
      const signed = await this.signer!.signTx(p.tx);
      this.set({ busy: "Submitting and waiting for the ledger..." });
      const sent = await sendAndPoll(this.chain, signed, p.plan.title);
      this.set({ pending: null });
      this.push("tx", `${p.plan.title}: done.`, sent.hash);
      await this.after(p.plan, sent.ledger);
    });
  }

  private async after(plan: Plan, ledger: number): Promise<void> {
    if (plan.id === "deploy") {
      const id = protectAccountId(this.chain, this.owner(), this.state.slot);
      localStorage.setItem(startKey(id), String(ledger));
      this.historyFrom = ledger;
      this.namer.addAccount(id, "your account");
      this.set({ account: id, accounts: [...this.state.accounts, { index: this.state.slot, id }], historyState: "ready", history: [] });
    }
    await this.refreshLoan();
    if (plan.id === "deploy" && this.state.signer?.kind === "testkey") {
      this.set({ busy: "Funding your account with friendbot..." });
      await this.fundAccountFromFriendbot();
    }
  }

  /** Test key only: friendbot can fund a contract address directly (rpc.Server.fundAddress, rpc/server.d.ts:894-920). */
  friendbotAccount(): Promise<void> {
    return this.guarded("Funding your account with friendbot...", () => this.fundAccountFromFriendbot());
  }
  private async fundAccountFromFriendbot(): Promise<void> {
    const f = await this.chain.server.fundAddress(this.acct());
    this.push("tx", "Friendbot sent your Parachute account 10,000 testnet XLM.", f.txHash);
    await this.refreshLoan();
  }

  deploy = (): Promise<void> => this.propose(deployPlan(st, this.owner(), this.state.slot));
  fund = (amount: bigint): Promise<void> => this.propose(fundPlan(st, this.owner(), this.acct(), amount));
  open = (collateral: bigint, borrow: bigint, hf: bigint): Promise<void> => this.propose(openPlan(st, this.owner(), this.acct(), collateral, borrow, hf));
  register = (s: Settings): Promise<void> => this.propose(registerPlan(st, this.owner(), this.acct(), s, this.state.loan?.config != null));
  pause = (paused: boolean): Promise<void> => this.propose(pausePlan(this.owner(), this.acct(), paused));
  withdraw = (amount: bigint): Promise<void> => this.propose(withdrawPlan(st, this.owner(), this.acct(), amount));
  repay = (amount: bigint): Promise<void> => this.propose(repayPlan(st, this.owner(), this.acct(), amount));
  trustline = (): Promise<void> => this.propose(trustlinePlan(st));

  // ---------- helper key: prices and the crash drill (no wallet signature) ----------

  private async helper(): Promise<Keypair> {
    let kp: Keypair | null = null;
    const saved = localStorage.getItem(HELPER_KEY);
    if (saved) {
      try {
        kp = Keypair.fromSecret(saved);
      } catch {
        kp = null;
      }
    }
    if (!kp) {
      kp = Keypair.random();
      localStorage.setItem(HELPER_KEY, kp.secret());
    }
    const exists = await this.chain.server.getAccount(kp.publicKey()).then(() => true, () => false);
    if (!exists) {
      const f = await this.chain.server.fundAddress(kp.publicKey());
      this.push("tx", "Friendbot funded this tab's helper key (it stamps oracle prices and runs the drill; it never touches your wallet).", f.txHash);
    }
    return kp;
  }

  /** Blend refuses prices older than 24 h; the demo oracle stamps on set, so re-stamp when older than 1 h. */
  private async freshPrices(): Promise<void> {
    const h = await this.helper();
    for (const r of await ensureFreshPrices(this.chain, st, h)) this.push("tx", "Re-stamped a stale demo-oracle price.", r.hash);
  }

  drill(): Promise<void> {
    return this.guarded("Running the crash drill...", async () => {
      this.set({ drill: true });
      try {
        const h = await this.helper();
        const r = await crashDrill(this.chain, st, h, this.acct(), (s) => this.push(s.kind ?? (s.hash ? "tx" : "info"), s.text, s.hash));
        if (!r.rescue) this.push("info", "No rescue landed in this drill.");
      } finally {
        this.set({ drill: false });
        await this.refreshLoan();
        await this.refreshHistory();
      }
    });
  }
}

export const short = (a: string): string => (a.length > 14 ? `${a.slice(0, 5)}...${a.slice(-4)}` : a);
