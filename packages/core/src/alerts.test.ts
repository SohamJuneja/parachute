// node --test packages/core/src/alerts.test.ts
// The alerts service's logic against a fake Telegram Bot API (an in-memory
// fetch that answers like https://api.telegram.org) and a fake chain source.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALERT_MIN_GAP_MS,
  ALERT_REPEAT_MS,
  AlertBot,
  type AlertRescue,
  type AlertState,
  adoptAlertState,
  type AlertSource,
  adoptSubs,
  alertsLink,
  conditionDue,
  conditions,
  emptyAlertState,
  emptySubs,
  type Fetch,
  handleCommand,
  type LoanStatus,
  MAX_WATCH_PER_CHAT,
  rescueDue,
  TelegramApi,
  TelegramError,
  type TgUpdate,
} from "./alerts.ts";
import { cid } from "./fake-chain.ts";
import { DEMO_ORACLE_NOTE, DEMO_WATCH_NOTE, judge, type OracleCheck, type ProviderPrice } from "./oracle-check.ts";
import { short } from "./protect.ts";
import { DEMO_MARKET, oneRescueNeed, positionFor, stressTest } from "./stress.ts";

const TOKEN = "123456789:AAFakeTokenForTestsOnly_abcdefghijklmn";
const A = cid(1);
const B = cid(2);
const NOT_REGISTERED = cid(3);
const KEEPER = "GC7UIFAB4XF5YXACM25VIFSXTUBGWZ64PHQVVL5DHQEEDDLPJ7MHMCTD";
const HOUR = 60 * 60_000;
/** The rescue ledger's close; the fake Telegram dates its messages 4 s later. */
const CLOSED_AT = "2027-01-15T08:00:00Z";

type Call = { method: string; params: Record<string, unknown>; url: string };

/** An in-memory Bot API. `fail` makes the next call of a method answer with an error. */
class FakeTelegram {
  calls: Call[] = [];
  updates: TgUpdate[] = [];
  fail: Record<string, { error_code: number; description: string; retry_after?: number }[]> = {};
  /** chats that blocked the bot: sendMessage answers 403 */
  blocked = new Set<string>();
  private messageId = 1;
  now = () => Math.floor(Date.now() / 1000);

  fetch: Fetch = async (url, init) => {
    const m = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
    assert.ok(m, `bad url ${url}`);
    assert.equal(m[1], TOKEN);
    assert.equal(init.method, "POST");
    assert.equal(init.headers["content-type"], "application/json");
    const method = m[2]!;
    const params = JSON.parse(init.body) as Record<string, unknown>;
    this.calls.push({ method, params, url });
    const f = this.fail[method]?.shift();
    const reply = (status: number, j: unknown) => ({ status, text: async () => JSON.stringify(j) });
    if (method === "sendMessage" && this.blocked.has(String(params.chat_id))) return reply(403, { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" });
    if (f) return reply(f.error_code, { ok: false, error_code: f.error_code, description: f.description, ...(f.retry_after ? { parameters: { retry_after: f.retry_after } } : {}) });
    switch (method) {
      case "getMe":
        return reply(200, { ok: true, result: { id: 1, is_bot: true, username: "parachute_test_bot" } });
      case "getUpdates": {
        const offset = Number(params.offset ?? 0);
        this.updates = this.updates.filter((u) => u.update_id >= offset);
        return reply(200, { ok: true, result: this.updates.slice(0, 100) });
      }
      case "sendMessage":
        return reply(200, { ok: true, result: { message_id: this.messageId++, date: this.now(), chat: { id: Number(params.chat_id) }, text: params.text } });
      case "setMyCommands":
        return reply(200, { ok: true, result: true });
      default:
        return reply(404, { ok: false, error_code: 404, description: "Not Found" });
    }
  };

  sent = () => this.calls.filter((c) => c.method === "sendMessage").map((c) => ({ chat: String(c.params.chat_id), text: String(c.params.text) }));
  message = (update_id: number, chat: number, text: string, type = "private"): TgUpdate => ({ update_id, message: { message_id: update_id, date: 0, chat: { id: chat, type }, text } });
}

const loan = (o: Partial<LoanStatus> = {}): LoanStatus => ({
  account: A,
  pool: "demo pool",
  code: "PUSD",
  hf: 12_000_000n,
  trigger: 10_500_000n,
  reserve: 1_000n * 10_000_000n,
  oneRescue: 500n * 10_000_000n,
  paused: false,
  pausedSince: null,
  pausedSinceExact: false,
  oracle: null,
  ...o,
});

/** An oracle check with XLM at `poolPrice` on the pool and `market` on two providers (14 decimals). */
const oracleAt = (poolPrice: bigint, market = 10_000_000_000_000n, o: Partial<OracleCheck> = {}): OracleCheck => {
  const p = (provider: ProviderPrice["provider"]): ProviderPrice => ({ provider, contract: cid(8), price: market, ageS: 10, fresh: true });
  const xlm = judge({ symbol: "XLM", code: "XLM", poolPrice, poolAgeS: 5, providers: [p("Reflector"), p("Chainlink")] });
  return { name: "demo pool", pool: cid(6), oracle: cid(7), at: 0, assets: [xlm], verdict: xlm.disagrees ? "disagree" : "agree", worst: xlm, ...o };
};

const rescue = (o: Partial<AlertRescue> = {}): AlertRescue => ({
  hash: "ab".repeat(32),
  ledger: 100,
  closedAt: CLOSED_AT,
  account: A,
  keeper: KEEPER,
  sent: 5_060_000_000n,
  repaid: 5_050_000_000n,
  fee: 12_345_678n,
  hfBefore: 10_200_000n,
  hfAfter: 11_500_000n,
  auctionCancelled: false,
  pool: "demo pool",
  code: "PUSD",
  guard: cid(9),
  ...o,
});

/** A source where A and B are registered; `loans` and `events` are what the next calls return. */
class FakeSource implements AlertSource {
  loans = new Map<string, LoanStatus>([[A, loan()], [B, loan({ account: B })]]);
  events: AlertRescue[] = [];
  /** set: the accounts' pool has a test oracle */
  oracleNote?: string;
  async registeredPool(account: string) {
    return this.loans.has(account) ? { name: "demo pool", oracleNote: this.oracleNote } : null;
  }
  async rescues(next: Readonly<Record<string, number>>) {
    const events = this.events;
    this.events = [];
    return { events, next: { ...next, [cid(9)]: 200 } };
  }
  async status(account: string) {
    return this.loans.get(account) ?? null;
  }
}

function setup(now = { t: 1_800_000_000_000 }) {
  const tg = new FakeTelegram();
  const source = new FakeSource();
  const logs: { msg: string; f?: Record<string, unknown> }[] = [];
  const saved = { subs: 0, state: 0 };
  const slept: number[] = [];
  const bot = new AlertBot({
    tg: new TelegramApi(TOKEN, tg.fetch),
    source,
    subs: emptySubs(),
    state: emptyAlertState(),
    saveSubs: () => saved.subs++,
    saveState: () => saved.state++,
    log: (msg, f) => logs.push({ msg, f }),
    keeperName: (g) => (g === KEEPER ? "Italy North" : undefined),
    txUrl: (h) => `https://stellar.expert/explorer/testnet/tx/${h}`,
    now: () => now.t,
    sleep: async (ms) => void slept.push(ms),
  });
  return { tg, source, bot, logs, saved, slept, now };
}

test("TelegramApi: POSTs JSON to /bot<token>/<method>; an error names the method, never the token", async () => {
  const tg = new FakeTelegram();
  const api = new TelegramApi(TOKEN, tg.fetch);
  assert.equal((await api.getMe()).username, "parachute_test_bot");
  await api.sendMessage("42", "x".repeat(5000));
  const sent = tg.calls.at(-1)!;
  assert.equal(String(sent.params.text).length, 4096);
  assert.deepEqual(sent.params.link_preview_options, { is_disabled: true });

  tg.fail.sendMessage = [{ error_code: 429, description: "Too Many Requests: retry after 7", retry_after: 7 }];
  await assert.rejects(api.sendMessage("42", "hi"), (e: unknown) => e instanceof TelegramError && e.code === 429 && e.retryAfter === 7 && !e.message.includes(TOKEN));

  // A network failure whose message carries the URL (some fetch errors do): the token is cut out.
  const leaky = new TelegramApi(TOKEN, async (url) => {
    throw new TypeError(`fetch failed for ${url}`);
  });
  await assert.rejects(leaky.getMe(), (e: unknown) => e instanceof TelegramError && e.code === 0 && !e.message.includes(TOKEN) && e.message.includes("<token>"));
});

test("commands: /start <account> subscribes in one tap; /watch, /list, /unwatch; refusals", async () => {
  const subs = emptySubs();
  const src = new FakeSource();
  const r1 = await handleCommand(`/start ${A}`, "42", subs, src);
  assert.equal(r1?.changed, true);
  assert.ok(r1!.reply.startsWith(`Watching ${short(A)} (demo pool).`));
  assert.deepEqual(subs.chats["42"]?.accounts, [A]);
  assert.equal((await handleCommand(`/watch ${A}`, "42", subs, src))?.reply, `Already watching ${A.slice(0, 5)}...${A.slice(-4)}.`);
  assert.equal((await handleCommand(`/watch@parachute_test_bot ${B}`, "42", subs, src))?.changed, true);
  assert.match((await handleCommand("/list", "42", subs, src))!.reply, new RegExp(`${A}\\n${B}$`));
  assert.match((await handleCommand(`/watch ${NOT_REGISTERED}`, "42", subs, src))!.reply, /not registered with a Parachute guard/);
  assert.match((await handleCommand("/watch GABC", "42", subs, src))!.reply, /not a contract address/);
  assert.match((await handleCommand(`/watch ${A.slice(0, -1)}A`, "42", subs, src))!.reply, /not a contract address/, "bad checksum");
  assert.match((await handleCommand("/start", "42", subs, src))!.reply, /^Parachute rescue alerts/);
  assert.equal(await handleCommand("hello", "-100", subs, src, false), null, "plain text in a group is not for the bot");
  assert.equal((await handleCommand(`/unwatch ${A}`, "42", subs, src))?.changed, true);
  assert.deepEqual(subs.chats["42"]?.accounts, [B]);
  assert.match((await handleCommand("/unwatch", "42", subs, src))!.reply, /^Stopped alerts for 1 account/);
  assert.equal(subs.chats["42"], undefined);
  assert.match((await handleCommand("/list", "42", subs, src))!.reply, /watches no accounts/);

  // At most MAX_WATCH_PER_CHAT accounts a chat.
  for (let i = 0; i < MAX_WATCH_PER_CHAT; i++) src.loans.set(cid(100 + i), loan({ account: cid(100 + i) }));
  for (let i = 0; i < MAX_WATCH_PER_CHAT; i++) await handleCommand(`/watch ${cid(100 + i)}`, "7", subs, src);
  assert.match((await handleCommand(`/watch ${A}`, "7", subs, src))!.reply, /already watches 20 accounts/);
});

test("start link: t.me/<bot>?start=<account> fits Telegram's 64-character [A-Za-z0-9_-] parameter", () => {
  const link = alertsLink("parachute_test_bot", A);
  assert.equal(link, `https://t.me/parachute_test_bot?start=${A}`);
  const param = new URL(link).searchParams.get("start")!;
  assert.match(param, /^[A-Za-z0-9_-]{1,64}$/);
});

test("pollTelegram: replies go to the chat that asked, the offset moves past each update, subscriptions are saved", async () => {
  const { tg, bot, saved } = setup();
  tg.updates = [tg.message(10, 42, `/start ${A}`), tg.message(11, 43, "/list"), tg.message(12, 42, "/list")];
  assert.equal(await bot.pollTelegram(0), 3);
  assert.equal(bot.state.offset, 13);
  assert.deepEqual(
    tg.sent().map((m) => m.chat),
    ["42", "43", "42"],
  );
  assert.match(tg.sent()[1]!.text, /watches no accounts/);
  assert.match(tg.sent()[2]!.text, new RegExp(A));
  assert.equal(saved.subs, 1);
  // The next poll confirms them: Telegram drops updates under the offset.
  assert.equal(await bot.pollTelegram(0), 0);
  assert.equal(tg.calls.filter((c) => c.method === "getUpdates").at(-1)!.params.offset, 13);
});

test("rescue alert: HF before and after, repaid, fee, keeper, tx link; one per account an hour; only to watchers", async () => {
  const { tg, source, bot, logs, now } = setup();
  tg.now = () => Date.parse(CLOSED_AT) / 1000 + 4;
  bot.subs.chats["42"] = { accounts: [A], since: "" };
  bot.subs.chats["43"] = { accounts: [A, B], since: "" };
  source.events = [rescue(), rescue({ account: NOT_REGISTERED, hash: "cd".repeat(32) })];
  assert.equal(await bot.rescueTick(), 2);
  const [m1, m2] = tg.sent();
  assert.deepEqual([m1!.chat, m2!.chat], ["42", "43"]);
  assert.equal(
    m1!.text,
    [
      `Parachute rescued ${short(A)} (demo pool) at ${rescue().closedAt.replace("T", " ").replace("Z", " UTC")}.`,
      "Health factor 1.020 before, 1.150 after.",
      "Repaid 505 PUSD, fee 1.2346 PUSD.",
      "Keeper: Italy North",
      `Transaction: https://stellar.expert/explorer/testnet/tx/${"ab".repeat(32)}`,
    ].join("\n"),
  );
  assert.deepEqual(bot.state.next, { [cid(9)]: 200 });
  const line = logs.find((l) => l.msg === "alert sent")!.f!;
  assert.equal(line.kind, "rescued");
  assert.equal(line.tx, "ab".repeat(32));
  assert.equal(line.delayS, 4);
  assert.equal(line.telegramDate, "2027-01-15T08:00:04.000Z");

  // A second rescue of A within the hour is held back; B's goes out.
  now.t += 10 * 60_000;
  source.events = [rescue({ hash: "ef".repeat(32) }), rescue({ account: B, hash: "01".repeat(32), repaid: undefined, keeper: "GCGSAFWZ5N62GIIHIHICZQO663LPRSXDPMXAMN2KS4ONMXUYPIBWUTZY" })];
  assert.equal(await bot.rescueTick(), 1);
  assert.match(tg.sent().at(-1)!.text, /Sent 506 PUSD to repay, fee/);
  assert.match(tg.sent().at(-1)!.text, /Keeper: GCGSA\.\.\.UTZY/);
  assert.ok(logs.some((l) => l.msg === "alert held back" && l.f?.tx === "ef".repeat(32)));
  now.t += HOUR;
  source.events = [rescue({ hash: "23".repeat(32) })];
  assert.equal(await bot.rescueTick(), 2);
});

test("condition alerts: within 0.02 of the trigger, reserve short of one rescue, paused over 24 h", () => {
  const t = 1_800_000_000_000;
  assert.match(conditions(loan({ hf: 10_690_000n }), t).near_trigger!, /health factor 1\.069 is within 0\.02 of your trigger 1\.050/);
  assert.equal(conditions(loan({ hf: 10_700_000n }), t).near_trigger, null, "exactly 0.02 above is not within");
  assert.match(conditions(loan({ hf: 10_400_000n }), t).near_trigger!, /is under your trigger 1\.050/);
  assert.match(conditions(loan({ hf: 10_600_000n, paused: true }), t).near_trigger!, /1\.060 is within 0\.02 of your trigger 1\.050, and protection is paused, so no keeper will rescue it/);
  assert.match(conditions(loan({ hf: 10_400_000n, paused: true }), t).near_trigger!, /1\.040 is under your trigger 1\.050, and protection is paused/);
  assert.equal(conditions(loan({ hf: null }), t).near_trigger, null, "no debt");
  assert.match(conditions(loan({ reserve: 499n * 10_000_000n }), t).low_reserve!, /reserve holds 499 PUSD, and one rescue at your trigger needs about 500 PUSD/);
  assert.equal(conditions(loan({ reserve: 500n * 10_000_000n }), t).low_reserve, null);
  assert.equal(conditions(loan({ oneRescue: null, reserve: 0n }), t).low_reserve, null, "unknown need: no alert");
  assert.equal(conditions(loan({ paused: true, pausedSince: t - 23 * HOUR, pausedSinceExact: true }), t).paused_long, null);
  assert.match(conditions(loan({ paused: true, pausedSince: t - 25 * HOUR, pausedSinceExact: true }), t).paused_long!, /paused since \S+ \S+ UTC, over 24 h/);
  assert.match(conditions(loan({ paused: true, pausedSince: t - 7 * 24 * HOUR, pausedSinceExact: false }), t).paused_long!, /paused since before/);
  for (const text of Object.values(conditions(loan({ hf: 10_600_000n, reserve: 0n, paused: true, pausedSince: 0, pausedSinceExact: true, oracle: oracleAt(30_000_000_000_000n) }), t))) assert.doesNotMatch(text!, /[\u2013\u2014]/);
});

test("rate limit: one per kind per account per hour; a condition that stays true or keeps coming back repeats daily; a new spell after a clear day", () => {
  const st = emptyAlertState();
  let t = 1_000_000;
  assert.equal(conditionDue(st, A, "near_trigger", true, t), true);
  assert.equal(conditionDue(st, A, "near_trigger", true, t + ALERT_MIN_GAP_MS), false, "still true: not again after an hour");
  assert.equal(conditionDue(st, A, "low_reserve", true, t), true, "another kind is separate");
  assert.equal(conditionDue(st, B, "near_trigger", true, t), true, "another account is separate");
  assert.equal(conditionDue(st, A, "near_trigger", true, t + ALERT_REPEAT_MS), true, "a day later: reminded");
  t += ALERT_REPEAT_MS;
  assert.equal(conditionDue(st, A, "near_trigger", false, t + 60_000), false);
  assert.equal(conditionDue(st, A, "near_trigger", true, t + 30 * 60_000), false, "back within the hour: held");
  assert.equal(conditionDue(st, A, "near_trigger", true, t + ALERT_MIN_GAP_MS), false, "back after an hour: the same spell");
  assert.equal(conditionDue(st, A, "near_trigger", false, t + 2 * ALERT_MIN_GAP_MS), false);
  assert.equal(conditionDue(st, A, "near_trigger", false, t + 2 * ALERT_MIN_GAP_MS + ALERT_REPEAT_MS - 1), false);
  assert.equal(st.announced[`${A}|near_trigger`], true, "false for less than a day: the spell goes on");
  assert.equal(conditionDue(st, A, "near_trigger", false, t + 2 * ALERT_MIN_GAP_MS + ALERT_REPEAT_MS), false);
  assert.equal(st.announced[`${A}|near_trigger`], undefined, "false for a day: the spell ends");
  assert.equal(conditionDue(st, A, "near_trigger", true, t + 2 * ALERT_MIN_GAP_MS + ALERT_REPEAT_MS + 1), true, "a new spell");
  assert.equal(rescueDue(st, A, 0), true);
  assert.equal(rescueDue(st, A, ALERT_MIN_GAP_MS - 1), false);
  assert.equal(rescueDue(st, A, ALERT_MIN_GAP_MS), true);
});

test("conditionTick sends to every watcher once, then holds; 429 waits retry_after; a blocked chat is unsubscribed", async () => {
  const { tg, source, bot, slept, now } = setup();
  bot.subs.chats["42"] = { accounts: [A], since: "" };
  bot.subs.chats["43"] = { accounts: [A], since: "" };
  source.loans.set(A, loan({ hf: 10_600_000n }));
  tg.fail.sendMessage = [{ error_code: 429, description: "Too Many Requests: retry after 3", retry_after: 3 }];
  assert.equal(await bot.conditionTick(), 2);
  assert.deepEqual(slept, [3000]);
  assert.equal(await bot.conditionTick(), 0);
  now.t += 2 * HOUR;
  assert.equal(await bot.conditionTick(), 0, "still near the trigger: the daily repeat is not due yet");

  // Chat 43 blocks the bot: Telegram answers 403 and the chat loses its subscriptions.
  source.loans.set(A, loan({ hf: 10_600_000n, reserve: 0n }));
  tg.blocked.add("43");
  assert.equal(await bot.conditionTick(), 1);
  assert.equal(bot.subs.chats["43"], undefined);
  assert.deepEqual(bot.subs.chats["42"]?.accounts, [A]);
});

// The bot chat's near-trigger alerts for one demo-pool loan (HF 1.056, trigger
// 1.050) on 28 to 31 Dec 2026, in UTC: each came seconds after another run of
// the shared demo oracle set XLM to $0.225, and the price was back at $0.30
// about 30 s later (the oracle's price_set events). So the condition was true
// for half a minute at a time, and each return after an hour was a new spell.
const DEMO_CRASHES = ["2026-12-28T21:12:19Z", "2026-12-29T01:02:29Z", "2026-12-29T06:25:44Z", "2026-12-29T17:32:14Z", "2026-12-29T18:54:14Z", "2026-12-31T09:47:44Z"].map(Date.parse);

test("near trigger on the demo pool: brief returns with every visitor's crash are one spell, reminded at most daily", async () => {
  const { tg, source, bot, now } = setup({ t: DEMO_CRASHES[0]! });
  bot.subs.chats["42"] = { accounts: [A], since: "" };
  const sentAt: number[] = [];
  for (const crash of DEMO_CRASHES) {
    now.t = crash;
    source.loans.set(A, loan({ hf: 10_560_000n }));
    if (await bot.conditionTick()) sentAt.push(crash);
    now.t = crash + 30_000;
    source.loans.set(A, loan({ hf: 14_080_000n }));
    await bot.conditionTick();
  }
  assert.deepEqual(sentAt, [DEMO_CRASHES[0], DEMO_CRASHES[5]], "the first one, then the first return a day or more after it");
  assert.ok(tg.sent().every((m) => /1\.056 is within 0\.02 of your trigger 1\.050/.test(m.text)));
  for (let i = 1; i < sentAt.length; i++) assert.ok(sentAt[i]! - sentAt[i - 1]! >= ALERT_REPEAT_MS);
});

test("a restart does not resend: the spell, its last send and when it cleared come back from the saved state", async () => {
  const disk: { state?: string } = {};
  const now = { t: DEMO_CRASHES[0]! };
  const start = (state: AlertState) => {
    const tg = new FakeTelegram();
    const source = new FakeSource();
    const bot = new AlertBot({
      tg: new TelegramApi(TOKEN, tg.fetch),
      source,
      subs: adoptSubs({ version: 1, chats: { "42": { accounts: [A], since: "" } } }),
      state,
      saveSubs: () => {},
      saveState: (s) => void (disk.state = JSON.stringify(s)),
      log: () => {},
      keeperName: () => undefined,
      txUrl: (h) => h,
      now: () => now.t,
      sleep: async () => {},
    });
    return { tg, source, bot };
  };
  let run = start(adoptAlertState(null));
  run.source.loans.set(A, loan({ hf: 10_560_000n }));
  assert.equal(await run.bot.conditionTick(), 1);
  now.t += 30_000;
  run.source.loans.set(A, loan({ hf: 14_080_000n }));
  await run.bot.conditionTick();
  for (const gap of [HOUR, 2 * HOUR, 11 * HOUR]) {
    // The service restarts (a deploy), reads state.json and finds the loan near its trigger again.
    now.t += gap;
    run = start(adoptAlertState(JSON.parse(disk.state!)));
    run.source.loans.set(A, loan({ hf: 10_560_000n }));
    assert.equal(await run.bot.conditionTick(), 0, `restarted ${gap / HOUR} h later`);
    assert.equal(run.tg.sent().length, 0);
  }
  // An old state.json, written before `cleared` and `level` existed, still holds the spell.
  const old = JSON.parse(disk.state!) as Partial<AlertState>;
  delete old.cleared;
  delete old.level;
  now.t += HOUR;
  run = start(adoptAlertState(old));
  run.source.loans.set(A, loan({ hf: 10_560_000n }));
  assert.equal(await run.bot.conditionTick(), 0, "a state file from before this change");
  now.t = DEMO_CRASHES[0]! + ALERT_REPEAT_MS;
  assert.equal(await run.bot.conditionTick(), 1, "a day after the first: the daily reminder");
});

test("a check that could not be made neither sends nor ends the spell: HF or rescue need unreadable", async () => {
  const { tg, source, bot, now } = setup();
  bot.subs.chats["42"] = { accounts: [A], since: "" };
  source.loans.set(A, loan({ hf: 10_600_000n, reserve: 0n }));
  assert.equal(await bot.conditionTick(), 2, "near the trigger and the reserve short");
  for (let i = 0; i < 3; i++) {
    now.t += 2 * HOUR;
    source.loans.set(A, loan({ hf: null, hfError: "RPC simulateTransaction: preflight queue full", oneRescue: null, reserve: 0n }));
    assert.equal(await bot.conditionTick(), 0);
    now.t += 2 * HOUR;
    source.loans.set(A, loan({ hf: 10_600_000n, oneRescue: null, oneRescueError: "get_positions failed", reserve: 0n }));
    assert.equal(await bot.conditionTick(), 0);
    source.loans.set(A, loan({ hf: 10_600_000n, reserve: 0n }));
    assert.equal(await bot.conditionTick(), 0, "readable again within the day: the same spell");
  }
  assert.equal(tg.sent().length, 2);
  assert.equal(bot.state.cleared[`${A}|near_trigger`], undefined, "an unreadable HF does not start the clear day");
});

test("within a spell a worse level goes out after an hour: near, then under the trigger, then paused", async () => {
  const { tg, source, bot, now } = setup();
  bot.subs.chats["42"] = { accounts: [A], since: "" };
  const at = (o: Partial<LoanStatus>) => {
    source.loans.set(A, loan(o));
    return bot.conditionTick();
  };
  assert.equal(await at({ hf: 10_600_000n }), 1);
  now.t += 10 * 60_000;
  assert.equal(await at({ hf: 10_400_000n }), 0, "worse, but within the hour");
  now.t += HOUR;
  assert.equal(await at({ hf: 10_400_000n }), 1, "under the trigger");
  assert.match(tg.sent().at(-1)!.text, /is under your trigger/);
  now.t += HOUR;
  assert.equal(await at({ hf: 10_600_000n }), 0, "better again: no news");
  assert.equal(await at({ hf: 10_400_000n }), 0, "under again: already told");
  assert.equal(await at({ hf: 10_400_000n, paused: true }), 1, "paused, so no keeper will rescue it");
  assert.match(tg.sent().at(-1)!.text, /protection is paused, so no keeper will rescue it/);
});

test("oracle alert: names the gap and both prices, says it is a warning only, labels a test oracle", () => {
  const text = (o: Partial<LoanStatus>) => conditions(loan(o), 0).oracle_off;
  assert.equal(
    text({ oracle: oracleAt(30_000_000_000_000n) }),
    [
      `${short(A)} (demo pool): your pool's oracle disagrees with the market by 200%. XLM is $0.3000 on the pool's oracle; the median of Reflector and Chainlink is $0.1000.`,
      "This is only a warning. Rescues and Blend's liquidations both follow the pool's oracle, so your protection works as before.",
    ].join("\n"),
  );
  assert.ok(text({ oracle: oracleAt(30_000_000_000_000n, undefined, { expected: DEMO_ORACLE_NOTE }) })!.split("\n").includes(`${DEMO_ORACLE_NOTE} You get this message once.`));
  assert.equal(text({ oracle: oracleAt(10_400_000_000_000n) }), null, "4% off");
  assert.equal(text({ oracle: null }), null, "no check, no alert");
  assert.equal(text({ hf: null, oracle: oracleAt(30_000_000_000_000n) }), null, "no debt: the price is no risk");
  assert.ok(text({ hf: null, hfError: "StalePrice 304", oracle: oracleAt(30_000_000_000_000n) }), "an unreadable HF is not no debt");
});

test("oracle alert on any other pool: rate-limited like the others, and a check that could not be made does not end the spell", async () => {
  const { tg, source, bot, now } = setup();
  bot.subs.chats["42"] = { accounts: [A], since: "" };
  const tick = async (oracle: OracleCheck | null) => {
    source.loans.set(A, loan({ oracle }));
    return bot.conditionTick();
  };
  const off = oracleAt(30_000_000_000_000n);
  assert.equal(await tick(off), 1);
  assert.match(tg.sent()[0]!.text, /your pool's oracle disagrees with the market by 200%/);
  assert.equal(await tick(off), 0);
  now.t += 2 * HOUR;
  assert.equal(await tick(null), 0);
  assert.equal(await tick({ ...off, verdict: "unknown", worst: null }), 0);
  assert.equal(await tick(off), 0, "the same spell: the daily repeat is not due yet");
  now.t += ALERT_REPEAT_MS;
  assert.equal(await tick(off), 1, "a day later: reminded");
  now.t += 2 * HOUR;
  assert.equal(await tick(oracleAt(10_000_000_000_000n)), 0, "they agree again");
  now.t += 2 * HOUR;
  assert.equal(await tick(off), 0, "off again after 2 h: the same spell");
  assert.equal(await tick(oracleAt(10_000_000_000_000n)), 0);
  now.t += ALERT_REPEAT_MS;
  assert.equal(await tick(oracleAt(10_000_000_000_000n)), 0, "they agreed for a day: the spell ends");
  assert.equal(await tick(off), 1, "a new spell");
});

test("oracle alert on a test-oracle pool: once per subscription, whatever the time, the spell or a restart", async () => {
  const { tg, source, bot, now, saved } = setup();
  const off = oracleAt(30_000_000_000_000n, undefined, { expected: DEMO_ORACLE_NOTE });
  source.loans.set(A, loan({ oracle: off }));
  source.loans.set(B, loan({ account: B, oracle: off }));
  bot.subs.chats["42"] = { accounts: [A], since: "" };
  tg.fail.sendMessage = [{ error_code: 400, description: "Bad Request" }];
  assert.equal(await bot.conditionTick(), 0, "a failed send does not count as told");
  assert.equal(await bot.conditionTick(), 1);
  assert.match(tg.sent().at(-1)!.text, /You get this message once\./);
  assert.ok(saved.subs > 0, "the mark is saved with the subscription");
  for (const gap of [60_000, HOUR, ALERT_REPEAT_MS, 30 * ALERT_REPEAT_MS]) {
    now.t += gap;
    assert.equal(await bot.conditionTick(), 0, `again after ${gap} ms`);
  }
  source.loans.set(A, loan({ oracle: oracleAt(10_000_000_000_000n, undefined, { expected: DEMO_ORACLE_NOTE }) }));
  await bot.conditionTick();
  now.t += ALERT_REPEAT_MS;
  source.loans.set(A, loan({ oracle: off }));
  assert.equal(await bot.conditionTick(), 0, "back after agreeing: still told");
  assert.deepEqual(adoptSubs(JSON.parse(JSON.stringify(bot.subs))), bot.subs, "a restart keeps the mark");

  // Another chat, and another account in the same chat, are subscriptions of their own.
  bot.subs.chats["43"] = { accounts: [A], since: "" };
  await handleCommand(`/watch ${B}`, "42", bot.subs, source);
  assert.deepEqual(bot.subs.chats["42"]!.told, [A], "watching a second account keeps the first one's mark");
  const n = tg.sent().length;
  assert.equal(await bot.conditionTick(), 2);
  assert.deepEqual(tg.sent().slice(n).map((m) => [m.chat, m.text.slice(0, short(A).length)]), [["43", short(A)], ["42", short(B)]]);
  assert.equal(await bot.conditionTick(), 0);

  // /unwatch and /watch again is a new subscription. The other kinds are not held to once.
  await handleCommand(`/unwatch ${A}`, "42", bot.subs, source);
  assert.deepEqual(bot.subs.chats["42"]!.told, [B]);
  await handleCommand(`/watch ${A}`, "42", bot.subs, source);
  assert.equal(await bot.conditionTick(), 1);
  source.loans.set(A, loan({ oracle: off, reserve: 0n }));
  assert.equal(await bot.conditionTick(), 2, "low reserve still goes to both watchers of A");
});

test("/watch on a test-oracle pool says the market comparison will always disagree there; elsewhere it does not", async () => {
  const src = new FakeSource();
  assert.doesNotMatch((await handleCommand(`/watch ${A}`, "1", emptySubs(), src))!.reply, /set by hand/);
  src.oracleNote = DEMO_WATCH_NOTE;
  const reply = (await handleCommand(`/watch ${A}`, "1", emptySubs(), src))!.reply;
  assert.ok(reply.endsWith("The demo pool's oracle is set by hand, so the comparison with the market will always disagree there: you get that warning once, not again."), reply);
});

test("operatorWatch: the same checks as /watch, and the chat is told", async () => {
  const { tg, bot } = setup();
  assert.equal((await bot.operatorWatch("42", A)).changed, true);
  assert.match(tg.sent()[0]!.text, /\(Added by the operator for a drill\.\)$/);
  assert.equal((await bot.operatorWatch("42", NOT_REGISTERED)).changed, false);
});

test("adoptSubs keeps valid accounts only and survives a bad file", () => {
  assert.deepEqual(adoptSubs(null), emptySubs());
  assert.deepEqual(adoptSubs({ version: 2, chats: {} }), emptySubs());
  const s = adoptSubs({ version: 1, chats: { "1": { accounts: [A, A, "GBAD", 7], since: "x" }, "2": { accounts: ["nope"] } } });
  assert.deepEqual(s, { version: 1, chats: { "1": { accounts: [A], since: "x" } } });
});

test("oneRescueNeed: the first rescue of the stress walk, repay plus fee, with the reserve unbounded", () => {
  const S7 = 10_000_000n;
  // The keeper drill's loan: 10,000 XLM, 1,710 PUSD, trigger 1.05, target 1.15, cap 500.
  const cfg = { trigger: 10_500_000n, target: 11_500_000n, cap: 500n * S7 };
  const input = { collateralXlm: 10_000n * S7, debtPusd: 1_710n * S7, reservePusd: 10n ** 12n, ...cfg };
  const first = stressTest(input, DEMO_MARKET).rescues[0]!;
  const p = positionFor(input, DEMO_MARKET);
  assert.equal(first.limitedBy, "need", "the repay to the target fits under the cap");
  assert.equal(oneRescueNeed({ bXlm: p.bXlm, dPusd: p.dPusd }, cfg, DEMO_MARKET), first.amount + first.fee);
  assert.ok(first.amount > 0n && first.fee > 0n);
  // A cap under that repay: the need is the cap plus its fee.
  const tight = { ...cfg, cap: 50n * S7 };
  const r = stressTest({ ...input, ...tight }, DEMO_MARKET).rescues[0]!;
  assert.equal(r.limitedBy, "cap");
  assert.equal(r.amount, 50n * S7);
  assert.equal(oneRescueNeed({ bXlm: p.bXlm, dPusd: p.dPusd }, tight, DEMO_MARKET), r.amount + r.fee);
  assert.equal(oneRescueNeed({ bXlm: p.bXlm, dPusd: 0n }, cfg, DEMO_MARKET), null);
});
