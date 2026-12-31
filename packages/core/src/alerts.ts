// Rescue alerts on Telegram: the logic of the alerts service
// (keeper/src/alerts-service.ts). Off-chain only; it reads chain data and
// sends messages, nothing else.
//
// - Rescues come from both guards' "rescue" events (allRescues, the reader
//   the status badge uses), so an alert fires whichever keeper landed it.
// - Every CONDITION_EVERY_MS the service reads each watched account and
//   checks four conditions: HF within 0.02 of the trigger, the reserve below
//   what one rescue needs (stress.ts oneRescueNeed), and protection paused for
//   over 24 h (from the account's ["parachute", "paused"] event,
//   contracts/account/src/lib.rs PausedChanged). A fourth is about the pool: its
//   oracle more than 5% off the median of Stellar's oracle providers
//   (oracle-check.ts), sent to accounts with a debt there. It is a warning only;
//   rescues follow the pool's oracle. A check that could not be made (the HF,
//   or what one rescue needs, unreadable) neither sends nor ends a spell.
// - At most one alert per kind per account per hour (ALERT_MIN_GAP_MS). A
//   condition that stays true is repeated once a day (ALERT_REPEAT_MS), not
//   every hour. A spell ends only once the condition has been false for a day
//   (ALERT_REPEAT_MS): on the demo pool every visitor's crash demo drops XLM
//   for about 30 s, so the same loan comes near its trigger and back many
//   times a day, and that is one spell, not many. Within a spell only a worse
//   level is sent before the day is up (near_trigger: under the trigger, or
//   paused), still at most once an hour.
// - The oracle warning on a pool whose oracle is a test oracle (the demo pool,
//   Blend's TestnetV2) is always true and no risk, so each subscription gets it
//   once, ever (Subs `told`); on any other pool it is limited like the rest.
// - Bot commands: /start [account], /watch <account>, /unwatch [account],
//   /list, /help. "t.me/<bot>?start=<account>" opens the chat and sends
//   "/start <account>" (https://core.telegram.org/bots/features#deep-linking:
//   up to 64 characters from A-Z, a-z, 0-9, _ and -; a contract id is 56).
// - Telegram Bot API over HTTPS: https://api.telegram.org/bot<token>/<method>,
//   replies {ok, result} or {ok: false, error_code, description, parameters}
//   (https://core.telegram.org/bots/api#making-requests). The token is never
//   logged and never part of an error message.
//
// Browser-safe like the rest of core: no Node built-ins. The service keeps
// the files; this module only edits the objects.

import { scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { type Chain, sv, txLink, view } from "./chain.ts";
import type { Deployment } from "./deployment.ts";
import { contractCodes, describeError } from "./errors.ts";
import { assetLine, fmtDeviation, type OracleCheck, oracleCheck, oraclePoolOf } from "./oracle-check.ts";
import { fmtAmount, fmtHf, readMarketView, type RescueLine, allRescues, rescueRepaid, short } from "./protect.ts";
import { oneRescueNeed } from "./stress.ts";

/** "within 0.02 of your trigger" (HF has 7 decimals). */
export const NEAR_TRIGGER_MARGIN = 200_000n;
/** One alert per kind per account per hour. */
export const ALERT_MIN_GAP_MS = 60 * 60_000;
/** A condition that stays true is sent again after a day. */
export const ALERT_REPEAT_MS = 24 * 60 * 60_000;
/** "protection paused for over 24 h" */
export const PAUSED_ALERT_AFTER_MS = 24 * 60 * 60_000;
export const MAX_WATCH_PER_CHAT = 20;
export const MAX_CHATS = 5_000;
/** sendMessage text is 1-4096 characters (https://core.telegram.org/bots/api#sendmessage). */
export const MAX_TEXT = 4096;
export const PROTECT_URL = "https://sohamjuneja.github.io/parachute/protect/";

export type AlertKind = "rescued" | "near_trigger" | "low_reserve" | "paused_long" | "oracle_off";
export const ALERT_KINDS: readonly AlertKind[] = ["rescued", "near_trigger", "low_reserve", "paused_long", "oracle_off"];

/** The subscriptions file. Chat ids are strings: Telegram's can exceed 2^31. */
export type Subs = { version: 1; chats: Record<string, ChatSubs> };
export type ChatSubs = {
  accounts: string[];
  since: string;
  /** accounts this chat already had the expected oracle warning for; /unwatch forgets it with the subscription */
  told?: string[];
};
/** Everything else the service keeps between restarts. */
export type AlertState = {
  version: 1;
  /** last alert sent, ms, by `${account}|${kind}` */
  sent: Record<string, number>;
  /** conditions already announced during the spell they are true for */
  announced: Record<string, boolean>;
  /** when an announced condition was first seen false again, ms; the spell ends a day later if it stays false */
  cleared: Record<string, number>;
  /** the level last sent in the spell (conditionLevel) */
  level: Record<string, number>;
  /** next ledger to read rescue events from, by guard */
  next: Record<string, number>;
  /** getUpdates offset: last update_id handled + 1 */
  offset: number;
};

export const emptySubs = (): Subs => ({ version: 1, chats: {} });
export const emptyAlertState = (): AlertState => ({ version: 1, sent: {}, announced: {}, cleared: {}, level: {}, next: {}, offset: 0 });

/** A file's contents, or a fresh object when the file is missing or not ours. */
export function adoptSubs(v: unknown): Subs {
  const s = v as Partial<Subs> | null;
  if (!s || s.version !== 1 || typeof s.chats !== "object" || s.chats === null) return emptySubs();
  const chats: Subs["chats"] = {};
  for (const [id, c] of Object.entries(s.chats)) {
    const accounts = Array.isArray(c?.accounts) ? c.accounts.filter(isContractId) : [];
    const told = Array.isArray(c?.told) ? c.told.filter((a) => accounts.includes(a)) : [];
    if (accounts.length) chats[id] = { accounts: [...new Set(accounts)], since: String(c.since ?? ""), ...(told.length ? { told: [...new Set(told)] } : {}) };
  }
  return { version: 1, chats };
}

export function adoptAlertState(v: unknown): AlertState {
  const s = v as Partial<AlertState> | null;
  if (!s || s.version !== 1) return emptyAlertState();
  return {
    version: 1,
    sent: { ...(s.sent ?? {}) },
    announced: { ...(s.announced ?? {}) },
    cleared: { ...(s.cleared ?? {}) },
    level: { ...(s.level ?? {}) },
    next: { ...(s.next ?? {}) },
    offset: Number(s.offset ?? 0) || 0,
  };
}

export const isContractId = (a: unknown): boolean => typeof a === "string" && /^C[A-Z2-7]{55}$/.test(a) && StrKey.isValidContract(a);

/** Every watched account, each once, with the chats that watch it. */
export function watchers(subs: Subs): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const [chat, c] of Object.entries(subs.chats)) for (const a of c.accounts) m.set(a, [...(m.get(a) ?? []), chat]);
  return m;
}

// ---------- rate limit ----------

const key = (account: string, kind: AlertKind) => `${account}|${kind}`;

/** A rescue alert: at most one per account per hour. Records the send when it is due. */
export function rescueDue(st: AlertState, account: string, now: number): boolean {
  const k = key(account, "rescued");
  if (now - (st.sent[k] ?? -Infinity) < ALERT_MIN_GAP_MS) return false;
  st.sent[k] = now;
  return true;
}

/**
 * A condition alert. `active` is whether the condition holds now, `level` how
 * bad it is (conditionLevel). Due when it holds and the last alert of this
 * kind for this account is at least an hour old, or a day old when it was
 * already announced during this spell and is no worse now. The spell ends
 * once the condition has been false for a day, so a condition that keeps
 * coming back is reminded daily, not on each return. Records the send when it
 * is due.
 */
export function conditionDue(st: AlertState, account: string, kind: Exclude<AlertKind, "rescued">, active: boolean, now: number, level = 1): boolean {
  const k = key(account, kind);
  if (!active) {
    if (st.announced[k]) {
      st.cleared[k] ??= now;
      if (now - st.cleared[k] >= ALERT_REPEAT_MS) endSpell(st, k);
    }
    return false;
  }
  delete st.cleared[k];
  const worse = level > (st.level[k] ?? 1);
  const gap = st.announced[k] && !worse ? ALERT_REPEAT_MS : ALERT_MIN_GAP_MS;
  if (now - (st.sent[k] ?? -Infinity) < gap) return false;
  st.sent[k] = now;
  st.announced[k] = true;
  st.level[k] = level;
  return true;
}

const endSpell = (st: AlertState, k: string): void => {
  delete st.announced[k];
  delete st.cleared[k];
  delete st.level[k];
};

/** How bad a condition is, for conditionDue: near_trigger is 1 near, 2 under the trigger, 3 paused near or under it; the rest are 1. */
export function conditionLevel(l: LoanStatus, kind: Exclude<AlertKind, "rescued">): number {
  if (kind !== "near_trigger" || l.hf === null) return 1;
  return l.paused ? 3 : l.hf < l.trigger ? 2 : 1;
}

/** Forget rate-limit entries for accounts nobody watches any more. */
export function pruneState(st: AlertState, watched: ReadonlySet<string>): void {
  for (const m of [st.sent, st.announced, st.cleared, st.level]) for (const k of Object.keys(m)) if (!watched.has(k.split("|")[0]!)) delete m[k];
}

// ---------- what the service reads ----------

/** One watched loan, as the condition check needs it. */
export type LoanStatus = {
  account: string;
  /** pool name (poolViews) */
  pool: string;
  /** the debt asset's code: PUSD or USDC */
  code: string;
  /** null: no debt (guard NoDebt 303) or HF unreadable (then `hfError`) */
  hf: bigint | null;
  hfError?: string;
  trigger: bigint;
  reserve: bigint;
  /** repay plus fee of one rescue at the trigger (oneRescueNeed); null when unknown or no debt */
  oneRescue: bigint | null;
  /** set when the reads for `oneRescue` failed, so null means unknown, not no debt */
  oneRescueError?: string;
  paused: boolean;
  /** when the pause began, ms; when it is older than the RPC's history this is the start of that history */
  pausedSince: number | null;
  /** false: the pause began before `pausedSince` (the oldest ledger the RPC keeps) */
  pausedSinceExact: boolean;
  /** the pool's oracle against the providers' median; null when the check could not be made */
  oracle: OracleCheck | null;
};

export type AlertRescue = RescueLine & { pool: string; code: string; guard: string };

/** What the service reads from chain. chainAlertSource is the real one; tests pass a fake. */
export type AlertSource = {
  /** the pool an account is protected in, or null when no guard has it registered; `oracleNote` when its oracle is a test oracle */
  registeredPool(account: string): Promise<{ name: string; oracleNote?: string } | null>;
  /** rescues on every guard from `next` on (by guard; missing: from the latest ledger), and where to resume */
  rescues(next: Readonly<Record<string, number>>): Promise<{ events: AlertRescue[]; next: Record<string, number> }>;
  /** null when no guard has the account registered any more */
  status(account: string): Promise<LoanStatus | null>;
};

// ---------- conditions and messages ----------

const hf3 = (v: bigint) => fmtHf(v);
const when = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";

/** The condition alerts that hold for `l` at `now`, with their text. */
export function conditions(l: LoanStatus, now: number): Record<Exclude<AlertKind, "rescued">, string | null> {
  const name = `${short(l.account)} (${l.pool})`;
  let near: string | null = null;
  if (l.hf !== null && l.hf < l.trigger + NEAR_TRIGGER_MARGIN) {
    const where = l.hf < l.trigger ? `is under your trigger ${hf3(l.trigger)}` : `is within 0.02 of your trigger ${hf3(l.trigger)}`;
    near = l.paused
      ? `${name}: health factor ${hf3(l.hf)} ${where}, and protection is paused, so no keeper will rescue it. Resume it on ${PROTECT_URL}`
      : l.hf < l.trigger
        ? `${name}: health factor ${hf3(l.hf)} ${where}. A keeper should rescue it within a few ledgers.`
        : `${name}: health factor ${hf3(l.hf)} ${where}. Under ${hf3(l.trigger)} a keeper repays part of the loan from your reserve.`;
  }
  let low: string | null = null;
  if (l.oneRescue !== null && l.reserve < l.oneRescue) {
    low = `${name}: the reserve holds ${fmtAmount(l.reserve)} ${l.code}, and one rescue at your trigger needs about ${fmtAmount(l.oneRescue)} ${l.code} (repay plus fee). With less, the next rescue repays only what the reserve covers. Add ${l.code} on ${PROTECT_URL}`;
  }
  let paused: string | null = null;
  if (l.paused && l.pausedSince !== null && now - l.pausedSince > PAUSED_ALERT_AFTER_MS) {
    const since = l.pausedSinceExact ? `since ${when(l.pausedSince)}` : `since before ${when(l.pausedSince)}`;
    paused = `${name}: protection has been paused ${since}, over 24 h. Keepers skip a paused account, so nothing rescues it. Resume it on ${PROTECT_URL}`;
  }
  let oracle: string | null = null;
  const worst = l.oracle?.worst;
  if (hasDebt(l) && l.oracle?.verdict === "disagree" && worst) {
    oracle = [
      `${name}: your pool's oracle disagrees with the market by ${fmtDeviation(worst.deviationPct!)}. ${assetLine(worst)}`,
      ...(l.oracle.expected ? [`${l.oracle.expected} You get this message once.`] : []),
      "This is only a warning. Rescues and Blend's liquidations both follow the pool's oracle, so your protection works as before.",
    ].join("\n");
  }
  return { near_trigger: near, low_reserve: low, paused_long: paused, oracle_off: oracle };
}

/** A loan with no debt cannot be liquidated, so the pool's price is no risk to it. An unreadable HF counts as a debt. */
const hasDebt = (l: LoanStatus): boolean => l.hf !== null || l.hfError !== undefined;

/** Whether the oracle check says nothing about `l` either way: no check, or an asset it could not compare. */
const oracleUnknown = (l: LoanStatus): boolean => hasDebt(l) && (l.oracle === null || l.oracle.verdict === "unknown");

/** The "rescued" alert. `keeper` is the keeper's name (or address); `url` the transaction's explorer link. */
export function rescueText(r: AlertRescue, keeper: string, url: string): string {
  const amount = r.repaid !== undefined ? `Repaid ${fmtAmount(r.repaid)} ${r.code}` : `Sent ${fmtAmount(r.sent)} ${r.code} to repay`;
  return [
    `Parachute rescued ${short(r.account)} (${r.pool}) at ${r.closedAt.replace("T", " ").replace("Z", " UTC")}.`,
    `Health factor ${hf3(r.hfBefore)} before, ${hf3(r.hfAfter)} after.`,
    `${amount}, fee ${fmtAmount(r.fee, 4)} ${r.code}${r.auctionCancelled ? ", and the Blend liquidation auction was cancelled" : ""}.`,
    `Keeper: ${keeper}`,
    `Transaction: ${url}`,
  ].join("\n");
}

// ---------- commands ----------

export const HELP = [
  "Parachute rescue alerts.",
  "/watch <account>: alerts for a Parachute account (its C... address)",
  "/unwatch <account>: stop one; /unwatch alone stops all",
  "/list: what this chat watches",
  "",
  "Alerts: a rescue landed; health factor within 0.02 of your trigger; the reserve below what one rescue needs; protection paused for over 24 h; your pool's oracle more than 5% off the market. A rescue alert at most once an hour per account; the others once a day while the condition holds or keeps coming back, sooner only if it gets worse.",
].join("\n");

/** The commands the bot registers with setMyCommands. */
export const COMMANDS = [
  { command: "watch", description: "Alerts for a Parachute account: /watch C..." },
  { command: "unwatch", description: "Stop alerts for one account, or all" },
  { command: "list", description: "Accounts this chat watches" },
  { command: "help", description: "What the alerts are" },
];

export type CommandResult = { reply: string; changed: boolean };

/** Adds `account` to `chat`'s list after checking a guard has it registered. */
export async function watch(subs: Subs, chat: string, account: string, source: Pick<AlertSource, "registeredPool">, now: Date = new Date()): Promise<CommandResult> {
  if (!isContractId(account)) return { reply: `${account.slice(0, 60)} is not a contract address. Your Parachute account is the C... address on /protect.`, changed: false };
  const c = subs.chats[chat];
  if (c?.accounts.includes(account)) return { reply: `Already watching ${short(account)}.`, changed: false };
  if ((c?.accounts.length ?? 0) >= MAX_WATCH_PER_CHAT) return { reply: `This chat already watches ${MAX_WATCH_PER_CHAT} accounts. /unwatch one first.`, changed: false };
  if (!c && Object.keys(subs.chats).length >= MAX_CHATS) return { reply: "The alerts service is full right now. Try again later.", changed: false };
  const pool = await source.registeredPool(account);
  if (!pool) return { reply: `${short(account)} is not registered with a Parachute guard. Turn on protection on ${PROTECT_URL} first.`, changed: false };
  subs.chats[chat] = { ...c, accounts: [...(c?.accounts ?? []), account], since: c?.since || now.toISOString() };
  return { reply: `Watching ${short(account)} (${pool.name}). You will get an alert when a keeper rescues it, when its health factor is within 0.02 of your trigger, when the reserve is below what one rescue needs, when protection has been paused for over 24 h, and when your pool's oracle is more than 5% off the market.${pool.oracleNote ? ` ${pool.oracleNote}` : ""}`, changed: true };
}

export function unwatch(subs: Subs, chat: string, account?: string): CommandResult {
  const c = subs.chats[chat];
  if (!c) return { reply: "This chat watches no accounts.", changed: false };
  if (!account) {
    delete subs.chats[chat];
    return { reply: `Stopped alerts for ${c.accounts.length === 1 ? "1 account" : `${c.accounts.length} accounts`}.`, changed: true };
  }
  if (!c.accounts.includes(account)) return { reply: `This chat does not watch ${short(account)}.`, changed: false };
  c.accounts = c.accounts.filter((a) => a !== account);
  if (c.told) c.told = c.told.filter((a) => a !== account);
  if (!c.accounts.length) delete subs.chats[chat];
  return { reply: `Stopped alerts for ${short(account)}.`, changed: true };
}

/** One message from a chat. Commands may carry "@botname" (groups); anything else gets the help text in private chats only. */
export async function handleCommand(text: string, chat: string, subs: Subs, source: Pick<AlertSource, "registeredPool">, privateChat = true): Promise<CommandResult | null> {
  const [head = "", arg] = text.trim().split(/\s+/);
  if (!head.startsWith("/")) return privateChat ? { reply: HELP, changed: false } : null;
  const cmd = head.slice(1).split("@")[0]!.toLowerCase();
  switch (cmd) {
    case "start":
      return arg ? watch(subs, chat, arg, source) : { reply: HELP, changed: false };
    case "watch":
      return arg ? watch(subs, chat, arg, source) : { reply: "Send /watch followed by your Parachute account's C... address.", changed: false };
    case "unwatch":
      return unwatch(subs, chat, arg);
    case "list": {
      const c = subs.chats[chat];
      return { reply: c ? `Watching:\n${c.accounts.join("\n")}` : "This chat watches no accounts. /watch <account> to start.", changed: false };
    }
    case "help":
      return { reply: HELP, changed: false };
    default:
      return privateChat ? { reply: HELP, changed: false } : null;
  }
}

// ---------- Telegram Bot API ----------

export class TelegramError extends Error {
  readonly method: string;
  readonly code: number;
  readonly description: string;
  /** seconds, from a 429's parameters.retry_after */
  readonly retryAfter?: number;
  constructor(method: string, code: number, description: string, retryAfter?: number) {
    super(`telegram ${method}: ${code} ${description}`);
    this.method = method;
    this.code = code;
    this.description = description;
    this.retryAfter = retryAfter;
  }
  /** The chat is gone for us: the user blocked the bot, left, or the chat was deleted. */
  get chatGone(): boolean {
    return this.code === 403 || (this.code === 400 && /chat not found/i.test(this.description));
  }
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;
export type TgUpdate = { update_id: number; message?: { message_id: number; date: number; chat: { id: number; type: string }; text?: string } };
export type TgMessage = { message_id: number; date: number };

export class TelegramApi {
  readonly #token: string;
  private readonly fetchFn: Fetch;
  private readonly base: string;
  constructor(token: string, fetchFn: Fetch = (u, i) => fetch(u, i), base = "https://api.telegram.org") {
    this.#token = token;
    this.fetchFn = fetchFn;
    this.base = base;
  }

  /** One Bot API call. Errors carry the method and Telegram's description, never the URL or the token. */
  async call<T>(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    let status = 0;
    let body = "";
    try {
      const r = await this.fetchFn(`${this.base}/bot${this.#token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = r.status;
      body = await r.text();
    } catch (e) {
      const m = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      throw new TelegramError(method, 0, m.split(this.#token).join("<token>"));
    }
    let j: { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } };
    try {
      j = JSON.parse(body);
    } catch {
      throw new TelegramError(method, status, `not JSON (HTTP ${status})`);
    }
    if (!j.ok) throw new TelegramError(method, j.error_code ?? status, String(j.description ?? "").split(this.#token).join("<token>"), j.parameters?.retry_after);
    return j.result as T;
  }

  getMe = () => this.call<{ id: number; username?: string }>("getMe", {});
  setMyCommands = (commands: typeof COMMANDS) => this.call<boolean>("setMyCommands", { commands });
  /** Long polling: Telegram holds the request up to `timeoutS` (https://core.telegram.org/bots/api#getupdates). */
  getUpdates = (offset: number, timeoutS: number) => this.call<TgUpdate[]>("getUpdates", { offset, timeout: timeoutS, allowed_updates: ["message"] }, (timeoutS + 15) * 1000);
  sendMessage = (chat: string, text: string) =>
    this.call<TgMessage>("sendMessage", { chat_id: chat, text: text.slice(0, MAX_TEXT), link_preview_options: { is_disabled: true } });
}

// ---------- the bot ----------

export type AlertBotOptions = {
  tg: TelegramApi;
  source: AlertSource;
  subs: Subs;
  state: AlertState;
  /** called after subs or state change, so the service can write its files */
  saveSubs: (s: Subs) => void;
  saveState: (s: AlertState) => void;
  log: (msg: string, f?: Record<string, unknown>) => void;
  /** keeper name for an address ("Italy North"), or undefined for a keeper not in deployments/public-keeper.json */
  keeperName: (address: string) => string | undefined;
  txUrl: (hash: string) => string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export class AlertBot {
  readonly subs: Subs;
  readonly state: AlertState;
  private readonly o: AlertBotOptions;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(o: AlertBotOptions) {
    this.o = o;
    this.subs = o.subs;
    this.state = o.state;
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * Sends one message, waiting out a 429 once (retry_after) and retrying a
   * network or 5xx failure once. A chat that blocked the bot or is gone loses
   * its subscriptions. Returns Telegram's message, or null.
   */
  async send(chat: string, text: string): Promise<TgMessage | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.o.tg.sendMessage(chat, text);
      } catch (e) {
        if (!(e instanceof TelegramError)) throw e;
        if (e.chatGone) {
          if (this.subs.chats[chat]) {
            delete this.subs.chats[chat];
            this.o.saveSubs(this.subs);
          }
          this.o.log("chat gone, unsubscribed", { chat, error: e.message });
          return null;
        }
        const retry = e.code === 429 || e.code === 0 || e.code >= 500;
        if (!retry || attempt === 1) {
          this.o.log("send failed", { chat, error: e.message });
          return null;
        }
        await this.sleep(Math.min(60, e.retryAfter ?? 2) * 1000);
      }
    }
    return null;
  }

  /** One message from Telegram. */
  async onUpdate(u: TgUpdate): Promise<void> {
    const m = u.message;
    if (!m?.text) return;
    const chat = String(m.chat.id);
    const r = await handleCommand(m.text, chat, this.subs, this.o.source, m.chat.type === "private");
    if (!r) return;
    if (r.changed) {
      this.o.saveSubs(this.subs);
      this.o.log("subscriptions changed", { chat, command: m.text.split(/\s+/)[0], accounts: this.subs.chats[chat]?.accounts.length ?? 0 });
    }
    await this.send(chat, r.reply);
  }

  /** One long poll. Telegram confirms updates below the offset, so each is handled once. */
  async pollTelegram(timeoutS: number): Promise<number> {
    const updates = await this.o.tg.getUpdates(this.state.offset, timeoutS);
    for (const u of updates) {
      try {
        await this.onUpdate(u);
      } catch (e) {
        this.o.log("update failed", { update: u.update_id, error: e instanceof Error ? e.message : String(e) });
      }
      this.state.offset = u.update_id + 1;
      this.o.saveState(this.state);
    }
    return updates.length;
  }

  /** An operator's request (deploy/azure/alerts-watch.sh): the same as /watch from that chat, and the chat is told. */
  async operatorWatch(chat: string, account: string): Promise<CommandResult> {
    const r = await watch(this.subs, chat, account, this.o.source);
    if (r.changed) this.o.saveSubs(this.subs);
    this.o.log("operator watch", { chat, account, changed: r.changed, reply: r.reply.slice(0, 120) });
    await this.send(chat, r.changed ? `${r.reply}\n(Added by the operator for a drill.)` : r.reply);
    return r;
  }

  /** New rescue events on every guard; an alert to each chat watching the account. */
  async rescueTick(): Promise<number> {
    const w = watchers(this.subs);
    const { events, next } = await this.o.source.rescues(this.state.next);
    let sent = 0;
    for (const r of events.sort((a, b) => a.ledger - b.ledger)) {
      const chats = w.get(r.account);
      if (!chats) continue;
      if (!rescueDue(this.state, r.account, this.now())) {
        this.o.log("alert held back", { kind: "rescued", account: r.account, tx: r.hash, reason: "one rescue alert per account an hour" });
        continue;
      }
      const keeper = this.o.keeperName(r.keeper) ?? short(r.keeper);
      const text = rescueText(r, keeper, this.o.txUrl(r.hash));
      for (const chat of chats) {
        const m = await this.send(chat, text);
        if (m) {
          sent++;
          this.o.log("alert sent", { kind: "rescued", account: r.account, chat, tx: r.hash, keeper, ledgerClosedAt: r.closedAt, telegramDate: new Date(m.date * 1000).toISOString(), delayS: m.date - Math.floor(Date.parse(r.closedAt) / 1000) });
        }
      }
    }
    this.state.next = next;
    this.o.saveState(this.state);
    return sent;
  }

  /** Sends `text` to each chat that has not had it for `account` in this subscription. A failed send is tried again at the next check. */
  private async tellOnce(account: string, chats: string[], text: string): Promise<number> {
    let sent = 0;
    for (const chat of chats) {
      if (this.subs.chats[chat]?.told?.includes(account)) continue;
      if (!(await this.send(chat, text))) continue;
      sent++;
      const c = this.subs.chats[chat];
      if (c?.accounts.includes(account)) c.told = [...(c.told ?? []), account];
      this.o.saveSubs(this.subs);
    }
    if (sent) this.o.log("alert sent", { kind: "oracle_off", account, chats: sent, once: true });
    return sent;
  }

  /** Reads every watched account and sends the condition alerts that are due. */
  async conditionTick(): Promise<number> {
    const w = watchers(this.subs);
    pruneState(this.state, new Set(w.keys()));
    let sent = 0;
    for (const [account, chats] of w) {
      let l: LoanStatus | null;
      try {
        l = await this.o.source.status(account);
      } catch (e) {
        this.o.log("status failed", { account, error: e instanceof Error ? e.message : String(e) });
        continue;
      }
      if (!l) continue;
      const now = this.now();
      const c = conditions(l, now);
      for (const kind of ["near_trigger", "low_reserve", "paused_long", "oracle_off"] as const) {
        if (kind === "oracle_off" && oracleUnknown(l)) continue;
        // An HF or rescue need that could not be read says nothing either way: no alert, and the spell goes on.
        if ((kind === "near_trigger" || kind === "low_reserve") && l.hfError !== undefined) continue;
        if (kind === "low_reserve" && l.oneRescueError !== undefined) continue;
        if (kind === "oracle_off" && l.oracle?.expected) {
          if (c.oracle_off !== null) sent += await this.tellOnce(account, chats, c.oracle_off);
          continue;
        }
        if (!conditionDue(this.state, account, kind, c[kind] !== null, now, conditionLevel(l, kind))) continue;
        for (const chat of chats) if (await this.send(chat, c[kind]!)) sent++;
        this.o.log("alert sent", { kind, account, chats: chats.length });
      }
    }
    this.o.saveState(this.state);
    return sent;
  }
}

// ---------- the chain source ----------

/** One pool's guard, as poolViews (keeper-run.ts) gives it. */
export type AlertPool = { name: string; st: Deployment };

type Reserve = { config: { index: number } };
type Positions = { collateral: Record<string, bigint>; liabilities: Record<string, bigint> };
type AccountCfg = { trigger: bigint; target: bigint; cap: bigint };

const pausedTopics = [xdr.ScVal.scvSymbol("parachute").toXDR("base64"), xdr.ScVal.scvSymbol("paused").toXDR("base64")];
/** Ledger in a getEvents cursor (its high 32 bits). */
const cursorLedger = (cursor: string): number => Number(BigInt(cursor.split("-")[0]!) >> 32n);
/** Shorter than the service's 60 s condition check, so each check reads the oracles once per pool. */
const ORACLE_CHECK_EVERY_MS = 50_000;
/** Testnet ledgers close about every 5 s; used only to date the oldest ledger the RPC keeps. */
const LEDGER_MS = 5_000;

/**
 * The real AlertSource. HF is guard.health (Blend's own math, read through the
 * guard), the trigger is guard.account_config, the reserve is the debt asset's
 * balance in the account, and one rescue's need is oneRescueNeed on the pool's
 * positions (read by reserve index, so it fits both pools). The oracle check is
 * per pool, not per account: one is shared by every account read within
 * ORACLE_CHECK_EVERY_MS.
 */
export function chainAlertSource(c: Chain, pools: AlertPool[]): AlertSource {
  /** account -> pool name, cached once found (a registration is not undone) */
  const where = new Map<string, AlertPool>();
  /** account -> when its current pause began, cached while it stays paused */
  const pauseSeen = new Map<string, { since: number; exact: boolean }>();
  /** pool -> its latest oracle check */
  const checks = new Map<string, { at: number; check: Promise<OracleCheck | null> }>();

  const oracleOf = (p: AlertPool): Promise<OracleCheck | null> => {
    const pool = oraclePoolOf(p.st);
    const known = checks.get(pool.pool);
    if (known && Date.now() - known.at < ORACLE_CHECK_EVERY_MS) return known.check;
    const check = oracleCheck(c, pool).catch((e) => {
      c.warn(`oracle check of ${p.name} failed: ${describeError(e)}`);
      return null;
    });
    checks.set(pool.pool, { at: Date.now(), check });
    return check;
  };

  const poolOf = async (account: string): Promise<{ p: AlertPool; cfg: AccountCfg } | null> => {
    const known = where.get(account);
    for (const p of known ? [known, ...pools.filter((x) => x !== known)] : pools) {
      const cfg = await view<AccountCfg | null>(c, p.st.contracts.guard!, "account_config", [sv.addr(account)]);
      if (cfg) {
        where.set(account, p);
        return { p, cfg: { trigger: BigInt(cfg.trigger), target: BigInt(cfg.target), cap: BigInt(cfg.cap) } };
      }
    }
    return null;
  };

  /** The newest PausedChanged event of the account still in the RPC's history (getEvents scans in pages: follow the cursor). */
  const pausedSince = async (account: string): Promise<{ since: number; exact: boolean }> => {
    const h = await c.server.getHealth();
    const filters = [{ type: "contract" as const, contractIds: [account], topics: [pausedTopics] }];
    let req: Parameters<typeof c.server.getEvents>[0] = { startLedger: h.oldestLedger, endLedger: h.latestLedger + 1, filters, limit: 100 };
    let last: { at: number; paused: boolean } | null = null;
    for (let page = 0; page < 60; page++) {
      const r = await c.server.getEvents(req);
      for (const e of r.events) {
        if (e.inSuccessfulContractCall === false) continue;
        const d = scValToNative(e.value) as { paused?: boolean };
        last = { at: Date.parse(e.ledgerClosedAt), paused: Boolean(d?.paused) };
      }
      if (!r.cursor || cursorLedger(r.cursor) >= h.latestLedger) break;
      req = { filters, limit: 100, cursor: r.cursor };
    }
    if (last?.paused) return { since: last.at, exact: true };
    return { since: Date.now() - (h.latestLedger - h.oldestLedger) * LEDGER_MS, exact: false };
  };

  return {
    async registeredPool(account) {
      const p = (await poolOf(account))?.p;
      if (!p) return null;
      const oracleNote = oraclePoolOf(p.st).watchNote;
      return { name: p.name, ...(oracleNote ? { oracleNote } : {}) };
    },

    async rescues(next) {
      const events: AlertRescue[] = [];
      const out: Record<string, number> = {};
      for (const p of pools) {
        const guard = p.st.contracts.guard!;
        const from = next[guard];
        if (from === undefined) {
          out[guard] = (await c.server.getLatestLedger()).sequence + 1;
          continue;
        }
        const r = await allRescues(c, p.st, from);
        for (const l of r.lines) {
          l.repaid = await rescueRepaid(c, l);
          events.push({ ...l, pool: p.name, code: p.st.assets.pusd!.code, guard });
        }
        out[guard] = r.nextLedger;
      }
      return { events, next: out };
    },

    async status(account) {
      const found = await poolOf(account);
      if (!found) return null;
      const { p, cfg } = found;
      const pool = p.st.contracts.pool!;
      const xlm = p.st.assets.xlm!.sac;
      const debt = p.st.assets.pusd!.sac;
      let hf: bigint | null = null;
      let hfError: string | undefined;
      try {
        hf = BigInt(await view<bigint>(c, p.st.contracts.guard!, "health", [sv.addr(account)]));
      } catch (e) {
        if (!contractCodes(e).includes(303)) hfError = e instanceof Error ? e.message.slice(0, 200) : String(e);
      }
      const [paused, reserve, oracle] = await Promise.all([
        view<boolean>(c, account, "paused").catch(() => false),
        view<bigint>(c, debt, "balance", [sv.addr(account)]).then(BigInt),
        oracleOf(p),
      ]);
      let oneRescue: bigint | null = null;
      let oneRescueError: string | undefined;
      if (hf !== null) {
        try {
          const [rx, rd, pos, m] = await Promise.all([
            view<Reserve>(c, pool, "get_reserve", [sv.addr(xlm)]),
            view<Reserve>(c, pool, "get_reserve", [sv.addr(debt)]),
            view<Positions>(c, pool, "get_positions", [sv.addr(account)]),
            readMarketView(c, p.st),
          ]);
          const bXlm = BigInt(pos.collateral[String(rx.config.index)] ?? 0n);
          const dPusd = BigInt(pos.liabilities[String(rd.config.index)] ?? 0n);
          oneRescue = oneRescueNeed({ bXlm, dPusd }, cfg, { cXlm: m.cXlm, lPusd: m.lPusd, bRateXlm: m.bRateXlm, dRatePusd: m.dRatePusd, pusdPrice: m.pusdPrice });
        } catch (e) {
          oneRescue = null;
          oneRescueError = e instanceof Error ? e.message.slice(0, 200) : String(e);
        }
      }
      let since: { since: number; exact: boolean } | null = null;
      if (paused) {
        since = pauseSeen.get(account) ?? (await pausedSince(account));
        pauseSeen.set(account, since);
      } else pauseSeen.delete(account);
      return { account, pool: p.name, code: p.st.assets.pusd!.code, hf, hfError, trigger: cfg.trigger, reserve, oneRescue, ...(oneRescueError ? { oneRescueError } : {}), paused, pausedSince: since?.since ?? null, pausedSinceExact: since?.exact ?? false, oracle };
    },
  };
}

/** The bot's start link for an account: opens the chat and subscribes in one tap. */
export const alertsLink = (bot: string, account: string): string => `https://t.me/${bot}?start=${account}`;
