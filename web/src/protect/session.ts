// State and actions for /protect: open a protected loan with your own wallet
// (or a test key), then watch and manage it.
//
// Each action is one transaction with the signer as its source. The page
// prepares it (simulate, add the owner path, re-simulate in enforce mode,
// assemble), shows a readback decoded from that exact transaction, and only
// then asks for the one signature. Contract IDs come from
// deployments/testnet.json at build time.

import { Buffer } from "buffer";
import {
  borrowFor,
  type Chain,
  crashDrill,
  deployPlan,
  describeError,
  ensureFreshPrices,
  estimateMigration,
  type MigrateEstimate,
  type MigrateState,
  type MigrateTx,
  accountAuctionNotice,
  moveOutcome,
  retryableTxFailure,
  TxFailed,
  view,
  sv,
  contractExists,
  lockStatus,
  nextMigrateTx,
  waitForFreeOracle,
  readMigrateState,
  reserveExcess,
  reservePlan,
  S7,
  walletLoanPlan,
  ErrorNamer,
  findProtectAccounts,
  fmtAmount,
  fundPlan,
  type Loan,
  makeChain,
  mergeDeployment,
  namesFor,
  openPlan,
  pausePlan,
  type Plan,
  protectAccountId,
  type Readback,
  readback,
  readLoan,
  readMarketView,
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
  findOzAccounts,
  ozAccountId,
  ozAccountProblem,
  ozPolicy,
  type OzPolicy,
  ozDeployPlan,
  ozMoveClosePlan,
  ozMoveOpenPlan,
  ozMoveStep,
  ozNamer,
  ozPausePlan,
  ozRescue,
  ozRulePlan,
  ozSigned,
  ozStack,
  type OzMove,
  type OzStatus,
  type OracleCheck,
  oracleCheck,
  oraclePoolOf,
  readOzLoan,
  readOzMove,
  readOzStatus,
  ozExtendPlan,
  ozRulesShort,
  preparePlan,
  ozRemoveRulePlan,
  OZ_MOVE_KEEP,
  sameHostFunction,
} from "@parachute/core";
import { Keypair, Networks, StrKey, type Transaction, type xdr } from "@stellar/stellar-sdk";
import deploymentJson from "../../../deployments/testnet.json";
import { connectWallet, feeKey, feeKeySigner, type Signer, testKey, testKeySigner, walletError } from "./wallet.ts";

/** The passkey path's kit, loaded on first use (@parachute/core/passkey and smart-account-kit), so other visitors never download it. */
type PasskeyMod = typeof import("@parachute/core/passkey");
type Passkey = { mod: PasskeyMod; kit: ReturnType<PasskeyMod["passkeyKit"]>; storage: InstanceType<PasskeyMod["IndexedDBStorage"]> };

export const st = mergeDeployment(deploymentJson as StaticDeployment);
/** Parachute's policy for OpenZeppelin smart accounts (deployments/testnet.json contracts.oz_policy); null before npm run deploy:oz-policy, and then the page offers no OZ path. */
export const OZ: OzPolicy | null = ozPolicy(st);
const ozOf = (): OzPolicy => {
  if (!OZ) throw new Error("deployments/testnet.json names no OpenZeppelin policy (npm run deploy:oz-policy).");
  return OZ;
};
export const EXPLORER = "https://stellar.expert/explorer/testnet";

export type Stage = "connect" | "deploy" | "rules" | "fund" | "open" | "migrate" | "reserve" | "protect" | "dashboard";
/** A Parachute account (contracts/account), or an OpenZeppelin smart account owned by the wallet key or by a passkey (ozOwner). */
export type AccountKind = "parachute" | "oz";
/** Who owns an OZ account: the wallet key (Signer::Delegated), or a passkey (Signer::External through the WebAuthn verifier). */
export type OzOwner = "wallet" | "passkey";
export type LogKind = "tx" | "info" | "warn" | "error";
export type LogEntry = { id: number; at: number; kind: LogKind; text: string; hash?: string };
/** `move`: for a migrate transaction, the chain state it was planned on, to tell what happened when its result is unknown. */
export type Pending = { plan: Plan; tx: Transaction; rb: Readback; preparedAt: number; move?: { state: MigrateState; tx: MigrateTx } };

export type ProtectState = {
  kind: AccountKind;
  /** OZ only: the wallet key or a passkey owns the account */
  ozOwner: OzOwner;
  /** passkey only: this browser keeps a passkey account from an earlier visit (the kit's IndexedDB) */
  passkeyStored: boolean;
  signer: { kind: Signer["kind"]; address: string; label: string } | null;
  /** OZ only: the account's rules (the wallet's own, the two Parachute ones) and the policy's pause */
  oz: OzStatus | null;
  /** OZ only: a Blend loan held by the wallet itself, to move into the smart account (null when there is none) */
  ozMove: OzMove | null;
  /** the signer's G account exists on testnet */
  ownerFunded: boolean;
  slot: number;
  accounts: { index: number; id: string }[];
  account: string | null;
  loan: Loan | null;
  history: RescueLine[];
  historyState: "idle" | "scanning" | "ready";
  /** the pool's oracle against the providers' median; null while the first check runs, "failed" when the last one could not be read */
  oracle: OracleCheck | "failed" | null;
  pending: Pending | null;
  busy: string | null;
  log: LogEntry[];
  error: string | null;
  drill: boolean;
  /** a Blend loan held by the wallet itself on this pool, to move into the account; null when there is none */
  walletLoan: MigrateState | null;
  /** what moving it takes, read before the first signature */
  estimate: MigrateEstimate | null;
  /** the next migrate transaction's number (1 based) */
  moveN: number;
  /** this session moved a wallet loan (the step strip shows the move path) */
  moving: boolean;
  /** the visitor chose to turn protection on without putting a reserve in first */
  skipReserve: boolean;
  /** the visitor chose to open a new loan instead of moving the wallet's */
  ignoreWalletLoan: boolean;
};

const initial = ({ kind, ozOwner }: { kind: AccountKind; ozOwner: OzOwner } = { kind: "parachute", ozOwner: "wallet" }): ProtectState => ({
  kind,
  ozOwner,
  passkeyStored: false,
  signer: null,
  oz: null,
  ozMove: null,
  ownerFunded: false,
  slot: 0,
  accounts: [],
  account: null,
  loan: null,
  history: [],
  historyState: "idle",
  oracle: null,
  pending: null,
  busy: null,
  log: [],
  error: null,
  drill: false,
  walletLoan: null,
  estimate: null,
  moveN: 1,
  moving: false,
  skipReserve: false,
  ignoreWalletLoan: false,
});

/** The reserve is next to nothing while the wallet holds PUSD to put in it. */
export const reserveLow = (l: Loan): boolean => l.reservePusd < l.debtPusd / 100n && (l.ownerPusd ?? 0n) > 0n;

/** The stage the visitor is at, from what is on chain. */
export function stageOf(s: ProtectState): Stage {
  if (!s.signer) return "connect";
  if (!s.account) return "deploy";
  const l = s.loan;
  if (!l) return "deploy";
  // An OZ account gets Parachute's two policy rules before anything else, and
  // comes back here if a replaced policy's rules are still on it, or if its
  // rules live too short for the public keepers to keep them alive.
  if (s.kind === "oz" && (!s.oz?.rules || ((s.oz.staleRules.length > 0 || ozRulesShort(s.oz)) && !l.config))) return "rules";
  const walletLoan = (s.walletLoan !== null || s.ozMove !== null) && !s.ignoreWalletLoan;
  if (l.collateralXlm === 0n && l.debtPusd === 0n && !l.config) {
    if (walletLoan) return "migrate";
    return l.accountXlm > 0n ? "open" : "fund";
  }
  if (walletLoan && !l.config) return "migrate"; // between the transactions of a move
  // A moved loan's reserve is only the borrow margin Blend refunded (a few stroops): ask for one while the wallet holds PUSD.
  // A new loan's is the whole borrow: offer back what the first two rescues do not need (core suggestedReserve).
  if (!l.config) return (reserveLow(l) || reserveExcess(l) > 0n) && !s.skipReserve ? "reserve" : "protect";
  return "dashboard";
}

/** The providers' prices change every 5 minutes at most often (Reflector), so the dashboard need not ask more than once a minute. */
const ORACLE_EVERY_MS = 60_000;
/** A prepared transaction older than this is rebuilt before signing (its time bounds are 300 s). */
const MAX_PENDING_AGE_MS = 240_000;
const HELPER_KEY = "parachute.protect.helper";
/** The account kind the visitor chose last, so a reload stays on the same path. */
const KIND_KEY = "parachute.protect.kind";
const savedKind = (): { kind: AccountKind; ozOwner: OzOwner } => {
  try {
    const k = OZ ? localStorage.getItem(KIND_KEY) : null;
    return k === "oz" ? { kind: "oz", ozOwner: "wallet" } : k === "passkey" ? { kind: "oz", ozOwner: "passkey" } : { kind: "parachute", ozOwner: "wallet" };
  } catch {
    return { kind: "parachute", ozOwner: "wallet" };
  }
};
const startKey = (account: string) => `parachute.protect.start.${account}`;
/** Testnet RPC keeps about 7 days (120,960 ledgers at 5 s). */
const RETENTION = 120_000;

export class ProtectSession {
  private state: ProtectState = initial(savedKind());
  private readonly listeners = new Set<(s: ProtectState) => void>();
  private nextLogId = 1;
  readonly chain: Chain;
  private signer: Signer | null = null;
  private namer = new ErrorNamer(st);
  private historyFrom: number | null = null;
  private loanQueue: Promise<void> = Promise.resolve();
  private pk: Passkey | null = null;
  /** passkey only: the passkey's Signer ScVal, External(WebAuthn verifier, key data), once an account is connected */
  private pkSigner: xdr.ScVal | null = null;
  private oracleRead: { at: number; xlmPrice: bigint } | null = null;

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
    // The passkey path keeps the kit's stored credential, so "Continue with a passkey" finds the account again; it ends the session.
    await this.pk?.kit.disconnect().catch(() => undefined);
    this.signer = null;
    this.pkSigner = null;
    this.historyFrom = null;
    this.set({ ...initial({ kind: this.state.kind, ozOwner: this.state.ozOwner }), log: this.state.log });
  }

  /** Before connecting: a Parachute account, or an OpenZeppelin smart account the wallet key or a passkey owns. */
  chooseKind(kind: AccountKind | "passkey"): void {
    if (this.state.signer || this.state.busy) return;
    if (kind !== "parachute" && !OZ) return;
    localStorage.setItem(KIND_KEY, kind);
    this.set(kind === "passkey" ? { kind: "oz", ozOwner: "passkey" } : { kind, ozOwner: "wallet" });
  }

  // ---------- the passkey path (core oz-passkey.ts) ----------

  private passkey(): boolean {
    return this.state.kind === "oz" && this.state.ozOwner === "passkey";
  }

  /** The kit, loaded and set up once: wasm.oz_account, SDF's WebAuthn verifier, the fee key as deployer, the passkey's credential in IndexedDB. */
  private async kit(fee: Keypair): Promise<Passkey> {
    if (this.pk) return this.pk;
    const mod = await import("@parachute/core/passkey");
    const storage = new mod.IndexedDBStorage();
    const kit = mod.passkeyKit({ rpcUrl: st.network.rpc, passphrase: this.chain.passphrase, accountWasm: ozOf().accountWasm, feeSecret: fee.secret(), storage });
    this.pk = { mod, kit, storage };
    return this.pk;
  }

  /**
   * "Continue with a passkey": the fee key (friendbot funds it), then the
   * account this browser's passkey made on an earlier visit, if the kit's
   * session finds one. Otherwise the deploy step offers a new passkey.
   */
  usePasskey(): Promise<void> {
    return this.guarded("Setting up the passkey path...", async () => {
      const fee = feeKey();
      const s = feeKeySigner(fee);
      this.signer = s;
      this.namer = this.newNamer();
      const exists = await this.chain.server.getAccount(s.address).then(() => true, () => false);
      if (!exists) {
        const f = await this.chain.server.fundAddress(s.address);
        this.push("tx", "Friendbot funded this tab's fee key (it pays every transaction's fee; it is no signer on your account).", f.txHash);
      }
      this.set({ signer: { kind: s.kind, address: s.address, label: s.label }, ownerFunded: true, accounts: [], account: null, loan: null, oz: null, ozMove: null, history: [], historyState: "idle", walletLoan: null, estimate: null, moveN: 1, moving: false, skipReserve: false });
      this.push("info", `Fee key ${short(s.address)} ready.`);
      const pk = await this.kit(fee);
      const stored = (await pk.storage.getAll().catch(() => [])).filter((c) => c.deploymentStatus === "deployed" && c.contractId);
      this.set({ passkeyStored: stored.length > 0 });
      const restored = await pk.kit.connectWallet().catch((e) => {
        console.warn("[protect] passkey restore", e);
        return null;
      });
      if (restored) await this.adoptPasskeyAccount(restored.contractId, "Found your passkey smart account");
      await this.refreshWalletLoan();
    });
  }

  /** The passkey account this browser keeps, after its session ran out: the passkey prompts once to show it is yours. */
  signInWithPasskey(): Promise<void> {
    return this.guarded("Waiting for your passkey...", async () => {
      const pk = await this.kit(feeKey());
      const r = await pk.kit.connectWallet({ prompt: true });
      if (!r) throw new Error("No passkey account in this browser.");
      await this.adoptPasskeyAccount(r.contractId, "Signed in to your passkey smart account");
    });
  }

  /** A new passkey (the browser prompts), then the kit deploys the OZ account with it as the one signer, paid by the fee key; friendbot funds the account. */
  deployPasskey(): Promise<void> {
    return this.guarded("Waiting for your passkey...", async () => {
      const pk = await this.kit(feeKey());
      const w = await pk.kit.createWallet("Parachute", "Parachute protect", { autoSubmit: true });
      if (!w.submitResult?.success) throw new Error(`The smart account was not deployed: ${w.submitResult?.error?.message ?? "no result"}`);
      this.push("tx", `Deployed your smart account ${short(w.contractId)}: its one signer is your new passkey.`, w.submitResult.hash);
      localStorage.setItem(startKey(w.contractId), String(w.submitResult.ledger ?? 0));
      this.historyFrom = w.submitResult.ledger ?? null;
      await this.adoptPasskeyAccount(w.contractId, null);
      this.set({ passkeyStored: true, historyState: "ready", history: [] });
      if (!this.state.ozMove) {
        this.set({ busy: "Funding your account with friendbot..." });
        await this.fundAccountFromFriendbot();
      }
    });
  }

  private async adoptPasskeyAccount(id: string, found: string | null): Promise<void> {
    const pk = this.pk!;
    this.pkSigner = await pk.mod.connectedSigner(pk.kit, pk.storage);
    this.nameAccount(id);
    this.set({ account: id, accounts: [{ index: -1, id }], loan: null, oz: null, history: [], historyState: this.historyFrom === null ? "idle" : this.state.historyState });
    if (found) this.push("info", `${found} ${short(id)}: its signer is your passkey.`);
    await this.refreshLoan();
    if (found) void this.refreshHistory();
  }

  /** The plan with the passkey as the account's signer (core ozPasskeyPlan); it prompts only when the transaction is prepared to send. */
  private withPasskey(plan: Plan): Plan {
    const pk = this.pk;
    const a = this.state.account;
    const rule = this.state.oz?.ownerRule;
    if (!pk || !a || rule == null) return plan;
    return pk.mod.ozPasskeyPlan(plan, a, pk.mod.ozPasskeySigner(pk.kit, { account: a, ruleId: rule, source: this.owner(), rpcUrl: st.network.rpc, passphrase: this.chain.passphrase }));
  }
  /** True when the plan has an entry the passkey signs. */
  private needsPasskey(plan: Plan): boolean {
    const a = this.state.account;
    return this.passkey() && !!a && plan.build.kind === "soroban" && !!plan.build.custom?.[a];
  }

  /** The deployment this account's guard pair is in: the OZ policy's for an OZ account. */
  private d() {
    return this.state.kind === "oz" ? ozStack(st, ozOf()) : st;
  }
  private newNamer(account?: string): ErrorNamer {
    return this.state.kind === "oz" ? ozNamer(st, ozOf(), account) : new ErrorNamer(st);
  }
  private nameAccount(id: string): void {
    if (this.state.kind === "oz") this.namer = ozNamer(st, ozOf(), id);
    else this.namer.addAccount(id, "your account");
  }

  private async adopt(s: Signer): Promise<void> {
    this.signer = s;
    this.namer = this.newNamer();
    const exists = await this.chain.server.getAccount(s.address).then(() => true, () => false);
    this.set({ signer: { kind: s.kind, address: s.address, label: s.label }, ownerFunded: exists });
    this.push("info", `${s.kind === "testkey" ? "Using a test key" : `Connected ${s.label}`}: ${short(s.address)}.`);
    const isOz = this.state.kind === "oz";
    const accounts = exists ? await (isOz ? findOzAccounts : findProtectAccounts)(this.chain, s.address) : [];
    const last = accounts.at(-1);
    this.set({ accounts, slot: last ? last.index : 0, account: last ? last.id : null, loan: null, oz: null, ozMove: null, history: [], historyState: "idle", walletLoan: null, estimate: null, moveN: 1, moving: false, skipReserve: false });
    if (exists) await this.refreshWalletLoan();
    if (last) {
      this.push("info", `Found your ${isOz ? "OpenZeppelin smart account" : "Parachute account"} ${short(last.id)} (slot ${last.index}).`);
      this.nameAccount(last.id);
      await this.refreshLoan();
      void this.refreshHistory();
    }
  }

  /** Start over in the next slot: a new account and a new loan, the old one stays as it is. */
  openAnother(): void {
    this.historyFrom = null;
    this.set({ slot: this.state.accounts.length, account: null, loan: null, oz: null, history: [], historyState: "idle", estimate: null, moveN: 1, moving: false, skipReserve: false });
    void this.refreshWalletLoan();
  }

  // ---------- reads ----------

  /** Serialized: each call reads after the previous one finished, so a caller always sees state from after its own action. */
  refreshLoan(): Promise<void> {
    const run = this.loanQueue.then(async () => {
      const a = this.state.account;
      if (!a) return;
      try {
        if (this.state.kind === "oz") {
          const r = await readOzLoan(this.chain, st, ozOf(), a, this.owner(), this.pkSigner ?? undefined);
          if (this.state.account === a) this.set({ loan: r.loan, oz: r.status });
          void this.refreshOracle();
          return;
        }
        const loan = await readLoan(this.chain, st, a);
        if (this.state.account === a) this.set({ loan });
        void this.refreshOracle();
      } catch (e) {
        console.warn("[protect] refresh", e);
      }
    });
    this.loanQueue = run;
    return run;
  }

  /** The oracle check for the dashboard: when the pool's XLM price has moved since the last one, or after ORACLE_EVERY_MS. */
  private async refreshOracle(): Promise<void> {
    const l = this.state.loan;
    if (!l?.config) return;
    const last = this.oracleRead;
    if (last && last.xlmPrice === l.market.xlmPrice && Date.now() - last.at < ORACLE_EVERY_MS) return;
    const mine = (this.oracleRead = { at: Date.now(), xlmPrice: l.market.xlmPrice });
    const oracle = await oracleCheck(this.chain, oraclePoolOf(this.d())).catch((e) => {
      console.warn("[protect] oracle check", e);
      return "failed" as const;
    });
    if (this.oracleRead !== mine) return; // a newer check is on its way
    if (oracle === "failed") this.oracleRead = null; // try again with the next loan refresh
    this.set({ oracle });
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
      const r = await rescueHistory(this.chain, this.d(), a, this.historyFrom);
      const known = new Set(this.state.history.map((l) => l.hash));
      const fresh = r.lines.filter((l) => !known.has(l.hash));
      this.historyFrom = r.nextLedger;
      this.set({ history: [...fresh, ...this.state.history].sort((x, y) => y.ledger - x.ledger), historyState: "ready" });
    } catch (e) {
      console.warn("[protect] history", e);
      this.set({ historyState: "ready" });
    }
  }

  /** Is there a loan in the wallet itself on this pool? Read against the account (or the slot's address before deploy). */
  async refreshWalletLoan(): Promise<void> {
    const s = this.state.signer;
    if (!s) return;
    if (this.state.kind === "oz") {
      const account = this.state.account ?? ozAccountId(this.chain, s.address, this.state.slot);
      try {
        const m = await readOzMove(this.chain, st, s.address, account);
        if (this.state.signer?.address === s.address) this.set({ ozMove: m.wc > 0n || m.wd > 0n ? m : null });
      } catch (e) {
        console.warn("[protect] wallet loan", e);
      }
      return;
    }
    const account = this.state.account ?? protectAccountId(this.chain, s.address, this.state.slot);
    try {
      const m = await readMigrateState(this.chain, st, s.address, account);
      const has = m.book.wc > 0n || m.book.wd > 0n;
      if (this.state.signer?.address === s.address) this.set({ walletLoan: has ? m : null, ...(has ? {} : { estimate: null }) });
    } catch (e) {
      console.warn("[protect] wallet loan", e);
    }
  }

  /** The whole move, before the first signature: transaction count and fees (simulates the first one). */
  estimateMove(): Promise<void> {
    return this.guarded("Planning the move from chain state...", async () => {
      await this.refreshWalletLoan();
      const w = this.state.walletLoan;
      if (!w || !this.state.account) return;
      this.set({ estimate: await estimateMigration(this.chain, st, w) });
    });
  }

  /** The next migrate transaction, planned from chain state read now, then the usual readback and one signature. */
  moveNext(): Promise<void> {
    return this.guarded("Planning the next transaction from chain state...", () => (this.state.kind === "oz" ? this.planOzMove() : this.planNextMove()));
  }

  /**
   * OZ: the next of the two move transactions (core oz-protect.ts), planned
   * from chain state read now. The account opens the wallet's loan first, so
   * it waits out another visitor's crash demo, as the migrator's move does.
   */
  private async planOzMove(): Promise<void> {
    await this.waitForCrashDemo();
    this.set({ busy: "Planning the next transaction from chain state..." });
    await this.freshPrices();
    const m = await readOzMove(this.chain, st, this.owner(), this.acct());
    if (m.wc === 0n && m.wd === 0n) {
      this.set({ ozMove: null });
      await this.refreshLoan();
      return;
    }
    if (m.problems.length) throw new Error(`This loan cannot be moved as it is: ${m.problems.join("; ")}`);
    this.set({ ozMove: m, moving: true });
    await this.prepare(ozMoveStep(m) === "open" ? ozMoveOpenPlan(st, m, this.ownerRule(), this.chain.passphrase) : ozMoveClosePlan(st, m));
  }

  /** The OZ account's rule the wallet signs with (read with the loan). */
  private ownerRule(): number {
    const r = this.state.oz?.ownerRule;
    if (r === null || r === undefined) throw new Error("This smart account has no rule your wallet can sign with alone.");
    return r;
  }
  private async planNextMove(): Promise<void> {
    await this.waitForCrashDemo();
    this.set({ busy: "Planning the next transaction from chain state..." });
    await this.freshPrices();
    const r = await nextMigrateTx(this.chain, st, this.owner(), this.acct(), this.state.moveN);
    if (!r) {
      const notice = accountAuctionNotice(await readMigrateState(this.chain, st, this.owner(), this.acct()));
      if (notice) this.push("warn", notice);
      this.set({ walletLoan: null });
      await this.refreshLoan();
      return;
    }
    this.set({ walletLoan: r.state, moving: true });
    await this.prepare(r.plan, { state: r.state, tx: r.tx });
  }

  /**
   * Before a move transaction: while another run holds the shared oracle's
   * lock (another visitor's crash demo), XLM can be down in any ledger, under
   * the move's 1.01 floor, and the move would revert. Wait until that run puts
   * the price back and releases (core waitForFreeOracle); this tab's own helper
   * key does not count. Returns true when it waited: what was planned before
   * is stale, plan again from fresh chain state.
   */
  private async waitForCrashDemo(): Promise<boolean> {
    let told = false;
    const waited = await waitForFreeOracle(this.chain, st, this.owner(), {
      self: this.helperId() ? [this.helperId()!] : [],
      onWait: (w) => {
        const text = `Waiting for another visitor's crash demo, about ${w.secondsLeft} s.`;
        if (!told) this.push("warn", `${text} It holds the shared oracle and may have XLM down, under your move's 1.01 floor. The move goes on from fresh chain state once that demo puts the price back.`);
        told = true;
        this.set({ busy: text });
      },
    });
    if (waited > 0) this.push("info", `The shared oracle is free again (waited ${Math.round(waited / 1000)} s).`);
    return waited > 0;
  }

  /**
   * A plain loan from the signer's own wallet on the demo pool, so there is a
   * wallet loan to move: with a test key or a real wallet (Varial and the
   * others sign it like any other transaction). Adds the PUSD trustline first
   * when the wallet has none, then reads back the supply-and-borrow.
   */
  makeTestWalletLoan(): Promise<void> {
    return this.guarded("Preparing a test loan from your wallet...", async () => {
      if (await this.hasPusdTrustline()) return this.prepareTestLoan();
      this.testLoanNext = true;
      this.push("info", "Your wallet has no PUSD trustline yet: add it first (it locks 0.5 XLM), then the test loan is read back for you to sign.");
      await this.prepare(trustlinePlan(st));
    });
  }
  private testLoanNext = false;
  /** The PUSD SAC answers balance() only for an account with a trustline. */
  private hasPusdTrustline(): Promise<boolean> {
    return view(this.chain, st.assets.pusd!.sac, "balance", [sv.addr(this.owner())]).then(
      () => true,
      () => false,
    );
  }
  private async prepareTestLoan(): Promise<void> {
    await this.freshPrices();
    const owner = this.owner();
    const xlm = BigInt(await view<bigint>(this.chain, st.assets.xlm!.sac, "balance", [sv.addr(owner)]));
    // keep 100 XLM for fees, reserves and the account deploy
    // An OZ move supplies the account's collateral from the wallet's free XLM before the wallet withdraws its own (core readOzMove): keep half free.
    const room = this.state.kind === "oz" ? (xlm - TEST_LOAN_KEEP - OZ_MOVE_KEEP) / 2n : xlm - TEST_LOAN_KEEP;
    const collateral = room < TEST_LOAN_XLM ? (room / S7) * S7 : TEST_LOAN_XLM;
    if (collateral < 100n * S7) throw new Error(`Your wallet holds ${fmtAmount(xlm)} XLM: fund it with friendbot first (10,000 testnet XLM).`);
    const market = await readMarketView(this.chain, st);
    // HF 1.10 at the lower of today's price and the demos' low, so another
    // tab's crash cannot push the loan under the 1.01 floor mid-move
    const sizedAt = market.xlmPrice < DEMO_LOW_XLM ? market.xlmPrice : DEMO_LOW_XLM;
    const borrow = borrowFor(collateral, TEST_LOAN_HF, { ...market, xlmPrice: sizedAt }) + S7; // one more PUSD so the HF lands just under 1.10 there
    await this.prepare(walletLoanPlan(st, owner, collateral, borrow, (TEST_LOAN_HF * market.xlmPrice) / sizedAt));
  }

  /**
   * Keep `keep` PUSD in the reserve and send the rest to the wallet (to the
   * fee key on the passkey path). Adds the PUSD trustline first when that
   * address has none, then reads back the withdrawal.
   */
  trimReserve(keep: bigint): Promise<void> {
    return this.guarded("Preparing the transaction...", async () => {
      if (await this.hasPusdTrustline()) return this.prepareTrim(keep);
      this.trimNext = keep;
      this.push("info", "Your wallet has no PUSD trustline yet: add it first (it locks 0.5 XLM), then the withdrawal is read back for you to sign.");
      await this.prepare(trustlinePlan(st));
    });
  }
  private trimNext: bigint | null = null;
  private async prepareTrim(keep: bigint): Promise<void> {
    const l = this.state.loan!;
    if (keep >= l.reservePusd) return this.skipTheReserve();
    await this.prepare(withdrawPlan(st, this.owner(), this.acct(), l.reservePusd - keep));
  }

  /** Go to protection without a reserve, or with the reserve as it is (rescues need one, so the settings step warns when it is short). */
  skipTheReserve(): void {
    this.set({ skipReserve: true });
  }
  /** Leave the wallet's loan where it is and open a new one in the account. */
  skipTheMove(): void {
    this.set({ ignoreWalletLoan: true });
  }

  // ---------- actions: prepare, read back, sign once ----------

  private owner(): string {
    return this.state.signer!.address;
  }
  private acct(): string {
    return this.state.account!;
  }

  propose(plan: Plan): Promise<void> {
    return this.guarded("Preparing the transaction...", () => this.prepare(plan));
  }

  private async prepare(plan0: Plan, move?: Pending["move"]): Promise<void> {
    {
      // An OZ account authorizes through the wallet's rule: the Parachute owner path becomes the OZ one.
      // A passkey account: the passkey signs the account's entries, so the readback comes from the recorded transaction and the passkey prompts only on sign (confirm).
      const plan = this.passkey()
        ? this.withPasskey(plan0)
        : this.state.kind === "oz" && this.state.account && this.state.oz?.ownerRule != null
          ? ozSigned(plan0, this.state.account, this.owner(), this.state.oz.ownerRule, this.chain.passphrase)
          : plan0;
      if (plan.id === "open") await this.freshPrices();
      const tx = await preparePlan(this.chain, this.owner(), plan, { recordOnly: this.needsPasskey(plan) });
      const who = { testkey: "test key", wallet: "wallet", passkey: "fee key" }[this.state.signer!.kind];
      const names = namesFor(this.d(), { [this.owner()]: `your ${who} (${short(this.owner())})` });
      const ozKind = this.state.kind === "oz";
      if (ozKind) names[ozOf().policy] = "Parachute policy";
      const acct = this.state.account ?? (plan.id === "deploy" ? protectAccountId(this.chain, this.owner(), this.state.slot) : plan.id === "oz-deploy" ? ozAccountId(this.chain, this.owner(), this.state.slot) : null);
      if (acct) names[acct] = `your ${ozKind ? "smart account" : "Parachute account"} (${short(acct)})`;
      this.set({ pending: { plan, tx, rb: readback(tx, st, names), preparedAt: Date.now(), move } });
    }
  }

  cancel(): void {
    this.testLoanNext = false;
    this.set({ pending: null });
  }

  confirm(): Promise<void> {
    const p = this.state.pending;
    if (!p) return Promise.resolve();
    if (Date.now() - p.preparedAt > MAX_PENDING_AGE_MS) {
      this.push("info", "That transaction was prepared over 4 minutes ago: rebuilt it. Check the readback again and sign.");
      this.set({ pending: null });
      return p.plan.id.startsWith("migrate-") ? this.moveNext() : this.propose(p.plan);
    }
    return this.guarded(`Waiting for your ${this.state.signer!.label} signature...`, async () => {
      if (p.move && (await this.waitForCrashDemo())) {
        this.set({ pending: null });
        this.push("info", "That transaction was planned before the crash demo: planned it again from fresh chain state. Check the readback again and sign.");
        return this.planNextMove();
      }
      this.set({ busy: `Waiting for your ${this.state.signer!.label} signature...` });
      let tx = p.tx;
      if (this.needsPasskey(p.plan)) {
        // The passkey signs now: the same call prepared again with its signature, re-simulated and assembled, then checked against the readback.
        tx = await preparePlan(this.chain, this.owner(), p.plan);
        if (!sameHostFunction(p.tx, tx)) throw new Error("The transaction prepared for your passkey's signature is not the one you read back. Nothing was sent: review it again.");
        this.set({ busy: "Sending with the fee key..." });
      }
      const signed = await this.signer!.signTx(tx);
      // a crash demo may have started while the wallet was open: then the signed transaction is not sent
      if (p.move && (await this.waitForCrashDemo())) {
        this.set({ pending: null });
        this.push("info", "Did not send the transaction you signed: a crash demo started while you signed it. Planned it again from fresh chain state. Check the readback again and sign.");
        return this.planNextMove();
      }
      this.set({ busy: "Submitting and waiting for the ledger..." });
      let sent: Awaited<ReturnType<typeof sendAndPoll>>;
      try {
        sent = await sendAndPoll(this.chain, signed, p.plan.title);
      } catch (e) {
        if (!p.move) throw e;
        this.set({ pending: null });
        throw new Error(await this.moveFailure(e, p.move, Buffer.from(signed.hash()).toString("hex")));
      }
      this.set({ pending: null });
      this.push("tx", `${p.plan.title}: done.`, sent.hash);
      await this.after(p.plan, sent.ledger);
    });
  }

  /**
   * What to tell the visitor when a migrate transaction did not succeed. A
   * TxFailed reverted whole, so nothing moved. Anything else (not confirmed in
   * time, an RPC error) leaves the result unknown: ask the network for the
   * transaction by its hash, and only if it has no answer read the pool
   * positions (core moveOutcome), then say what that shows.
   */
  private async moveFailure(e: unknown, move: NonNullable<Pending["move"]>, hash: string): Promise<string> {
    const why = this.describe(e);
    if (e instanceof TxFailed) {
      const held = await lockStatus(this.chain, st, this.owner()).catch(() => undefined);
      const again =
        held && held.holder !== this.helperId()
          ? "Another visitor's crash demo took the shared oracle as it landed. Review it again: the page waits for that demo, then plans from fresh chain state."
          : retryableTxFailure(e)
            ? "The pool changed between preparing it and the ledger it reached. Review it again: it is planned from fresh chain state."
            : "Review it again to plan it from fresh chain state.";
      return `${why}. It reverted whole: nothing moved. ${again}`;
    }
    try {
      const o = await moveOutcome(this.chain, hash, move.state, () => readMigrateState(this.chain, st, this.owner(), this.acct()), move.tx);
      if (o.after) this.set({ walletLoan: o.after.book.wc > 0n || o.after.book.wd > 0n ? o.after : null });
      if (o.landed) this.set({ moveN: this.state.moveN + 1 });
      await this.refreshLoan().catch(() => undefined);
      return `${why}. ${o.text}`;
    } catch (e2) {
      return `${why}. ${this.describe(e2)}.`;
    }
  }

  private async after(plan: Plan, ledger: number): Promise<void> {
    if (plan.id === "trustline" && this.trimNext !== null) {
      const keep = this.trimNext;
      this.trimNext = null;
      this.set({ busy: "Preparing the withdrawal..." });
      await this.refreshLoan();
      return this.prepareTrim(keep);
    }
    // The reserve step is done once PUSD moved either way; the settings step follows.
    if ((plan.id === "withdraw" || plan.id === "reserve") && !this.state.loan?.config) this.set({ skipReserve: true });
    if (plan.id === "trustline" && this.testLoanNext) {
      this.testLoanNext = false;
      this.set({ busy: "Preparing the test loan..." });
      await this.refreshLoan();
      return this.prepareTestLoan();
    }
    if (plan.id === "deploy" || plan.id === "oz-deploy") {
      const id = plan.id === "deploy" ? protectAccountId(this.chain, this.owner(), this.state.slot) : ozAccountId(this.chain, this.owner(), this.state.slot);
      localStorage.setItem(startKey(id), String(ledger));
      this.historyFrom = ledger;
      this.nameAccount(id);
      this.set({ account: id, accounts: [...this.state.accounts, { index: this.state.slot, id }], historyState: "ready", history: [] });
    }
    await this.refreshLoan();
    const o = this.state.oz;
    if (plan.id.startsWith("oz-rule-") && o && (!o.rules || o.staleRules.length > 0 || ozRulesShort(o))) {
      // Each rule change is read back once the one before it lands: a new rule's id follows the last one's.
      this.set({ busy: "Preparing the next rule change..." });
      return this.prepare(this.nextRulePlan());
    }
    if (plan.id.startsWith("oz-move-")) {
      await this.refreshWalletLoan();
      if (!this.state.ozMove) this.push("info", "Your wallet's loan is now in your smart account: the wallet owes nothing and holds no collateral on the pool.");
      return;
    }
    if (plan.id.startsWith("migrate-") || plan.id === "wallet-loan" || plan.id === "deploy" || plan.id === "oz-deploy") {
      await this.refreshWalletLoan();
      if (plan.id.startsWith("migrate-")) {
        this.set({ moveN: this.state.moveN + 1 });
        if (!this.state.walletLoan) this.push("info", "Your wallet's loan is now in your Parachute account: the wallet owes nothing and holds no collateral on the pool.");
      }
    }
    if ((plan.id === "deploy" || plan.id === "oz-deploy") && this.state.signer?.kind === "testkey" && !this.state.walletLoan && !this.state.ozMove) {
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
    this.push("tx", `Friendbot sent your ${this.state.kind === "oz" ? "smart account" : "Parachute account"} 10,000 testnet XLM.`, f.txHash);
    await this.refreshLoan();
  }

  deploy = (): Promise<void> => this.propose(this.state.kind === "oz" ? ozDeployPlan(ozOf(), this.owner(), this.state.slot) : deployPlan(st, this.owner(), this.state.slot));
  fund = (amount: bigint): Promise<void> => this.propose(fundPlan(st, this.owner(), this.acct(), amount));
  open = (collateral: bigint, borrow: bigint, hf: bigint): Promise<void> => this.propose(openPlan(st, this.owner(), this.acct(), collateral, borrow, hf));
  register = (s: Settings): Promise<void> => this.propose(registerPlan(this.d(), this.owner(), this.acct(), s, this.state.loan?.config != null));
  pause = (paused: boolean): Promise<void> =>
    this.propose(this.state.kind === "oz" ? ozPausePlan(ozOf(), this.owner(), this.acct(), this.ownerRule(), paused, this.chain.passphrase) : pausePlan(st, this.owner(), this.acct(), paused));
  /** OZ: the next of Parachute's two rules (the pool's first). */
  addRule = (): Promise<void> => this.guarded("Preparing the transaction...", () => this.prepare(this.nextRulePlan()));
  private nextRulePlan(): Plan {
    const o = this.state.oz;
    // A replaced policy's rules go first, then the pool's (1 of 2) and the debt
    // asset's (2 of 2), then the rent that lets the public keepers keep them alive.
    const stale = o?.staleRules[0];
    if (stale) return ozRemoveRulePlan(this.owner(), this.acct(), this.ownerRule(), stale.id, stale.policies, this.chain.passphrase);
    if (o?.rules) return ozExtendPlan(this.acct(), o.rules);
    if (o?.poolRule == null) return ozRulePlan(st, ozOf(), this.owner(), this.acct(), this.ownerRule(), "pool", 1, o?.debtRule == null ? 2 : 1, this.chain.passphrase);
    return ozRulePlan(st, ozOf(), this.owner(), this.acct(), this.ownerRule(), "debt", 2, 2, this.chain.passphrase);
  }

  /** OZ: use a smart account the wallet already has (its Default rule must let the wallet sign alone). */
  connectOz(address: string): Promise<void> {
    return this.guarded("Reading your smart account...", async () => {
      const a = address.trim();
      if (!StrKey.isValidContract(a)) throw new Error("That is not a contract address (C...).");
      if (!(await contractExists(this.chain, a))) throw new Error(`${short(a)} does not exist on testnet.`);
      const status = await readOzStatus(this.chain, st, ozOf(), this.owner(), a, this.owner());
      const bad = ozAccountProblem(status, this.owner());
      if (bad) throw new Error(`${short(a)}: ${bad}.`);
      this.historyFrom = null;
      this.nameAccount(a);
      this.set({ account: a, oz: status, loan: null, history: [], historyState: "idle", accounts: this.state.accounts.some((x) => x.id === a) ? this.state.accounts : [...this.state.accounts, { index: -1, id: a }] });
      this.push("info", `Using your smart account ${short(a)}: your wallet signs through its rule ${status.ownerRule}.`);
      await this.refreshLoan();
      await this.refreshWalletLoan();
      void this.refreshHistory();
    });
  }
  withdraw = (amount: bigint): Promise<void> => this.propose(withdrawPlan(st, this.owner(), this.acct(), amount));
  repay = (amount: bigint): Promise<void> => this.propose(repayPlan(st, this.owner(), this.acct(), amount));
  trustline = (): Promise<void> => this.propose(trustlinePlan(st));
  reserve = (amount: bigint): Promise<void> => this.propose(reservePlan(st, this.owner(), this.acct(), amount));

  // ---------- helper key: prices and the crash drill (no wallet signature) ----------

  /** This tab's helper key's address, if it has one (its lock is ours, not another visitor's). */
  private helperId(): string | null {
    try {
      const saved = localStorage.getItem(HELPER_KEY);
      return saved ? Keypair.fromSecret(saved).publicKey() : null;
    } catch {
      return null;
    }
  }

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
        const step = (s: { text: string; hash?: string; kind?: LogKind }) => this.push(s.kind ?? (s.hash ? "tx" : "info"), s.text, s.hash);
        const r =
          this.state.kind === "oz"
            ? await crashDrill(this.chain, this.d(), h, this.acct(), step, {
                readLoan: async (a) => (await readOzLoan(this.chain, st, ozOf(), a, this.owner(), this.pkSigner ?? undefined)).loan,
                rescue: (keeper, a) => ozRescue(this.chain, st, ozOf(), keeper.kp, a),
              })
            : await crashDrill(this.chain, st, h, this.acct(), step);
        if (!r.rescue) this.push("info", "No rescue landed in this drill.");
      } finally {
        this.set({ drill: false });
        await this.refreshLoan();
        await this.refreshHistory();
      }
    });
  }
}

/** The test wallet loan: 5,000 XLM, HF 1.10 at XLM $0.225 (about 1.47 at $0.30). */
const TEST_LOAN_XLM = 5_000n * S7;
const TEST_LOAN_KEEP = 100n * S7;
const TEST_LOAN_HF = 11_000_000n;
/** The lowest XLM price the demo pool's runs set: npm run demo and drill:auction
 *  hold $0.225 (scripts/demo.ts:229, scripts/drill-auction.ts:85). */
const DEMO_LOW_XLM = 2_250_000n;

export const short = (a: string): string => (a.length > 14 ? `${a.slice(0, 5)}...${a.slice(-4)}` : a);
