// node keeper/src/alerts-service.ts: rescue alerts on Telegram, a process of
// its own beside the keeper. It runs on the Italy North VM only
// (deploy/azure/set-alerts-secret.sh refuses KEEPER=2), so no alert is sent
// twice. The logic is packages/core/src/alerts.ts; this file keeps the files
// and the loops.
//
//   - Telegram: long polling with getUpdates (no inbound port, no webhook),
//     commands /start, /watch, /unwatch, /list, /help.
//   - Rescues: both guards' "rescue" events every RESCUE_EVERY_MS, so an alert
//     fires whichever keeper landed the rescue.
//   - Conditions (HF near the trigger, reserve short of one rescue, paused for
//     over 24 h) for every watched account every CONDITION_EVERY_MS.
//   - Files in ALERTS_DIR (systemd StateDirectory, 0700, root): subscriptions.json
//     and state.json, both 0600, each written to a temporary file and renamed.
//     inbox/ takes operator requests (keeper/src/alerts-admin.ts), so this
//     process stays the only writer of the subscriptions.
//   - One JSON object per line on stdout (journald keeps them). The bot token
//     is never logged.
//
// Env: TELEGRAM_BOT_TOKEN (systemd reads it from the root-only
// /etc/parachute/alerts.env), ALERTS_DIR (default /var/lib/parachute-alerts),
// STELLAR_RPC_URL, TELEGRAM_API_BASE (default https://api.telegram.org; a local
// fake Bot API for tests).

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as core from "../../packages/core/src/index.ts";
import { AlertBot, adoptAlertState, adoptSubs, chainAlertSource, TelegramApi, TelegramError, COMMANDS, watchers } from "../../packages/core/src/alerts.ts";
import { poolViews } from "../../packages/core/src/keeper-run.ts";
import { loadState, ROOT } from "../../scripts/lib/net.ts";

const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const EXPLORER = "https://stellar.expert/explorer/testnet";
const DIR = process.env.ALERTS_DIR ?? "/var/lib/parachute-alerts";
const RESCUE_EVERY_MS = 5_000;
const CONDITION_EVERY_MS = 60_000;
const ALIVE_EVERY_MS = 10 * 60_000;
const POLL_TIMEOUT_S = 25;

type Fields = Record<string, unknown>;
const emit = (level: "info" | "warn" | "error", msg: string, f: Fields = {}): void => {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...f }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  (level === "info" ? process.stdout : process.stderr).write(line + "\n");
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}
/** Root-only: the file is 0600, written in full to a temporary file first and renamed over the old one. */
function writeJson(path: string, v: unknown): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(v, null, 1) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

async function main(): Promise<void> {
  process.umask(0o077);
  const token = process.env.TELEGRAM_BOT_TOKEN ?? "";
  delete process.env.TELEGRAM_BOT_TOKEN;
  if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(token)) {
    emit("error", "fatal: TELEGRAM_BOT_TOKEN is missing or not a bot token (deploy/azure/set-alerts-secret.sh)");
    process.exit(1);
  }
  mkdirSync(join(DIR, "inbox"), { recursive: true, mode: 0o700 });
  const subsPath = join(DIR, "subscriptions.json");
  const statePath = join(DIR, "state.json");

  const st = loadState();
  if (!st?.contracts.guard) throw new Error("no deployments/testnet.json with a guard");
  const chain = core.makeChain({ rpcUrl: RPC_URL, passphrase: st.network.passphrase, explorer: EXPLORER, log: () => {}, print: () => {}, warn: (m) => emit("warn", `retrying: ${m}`) });
  const pools = poolViews(st).map((v) => ({ name: v.name, st: v.st }));
  const keepers = core.publicKeepers(readJson(join(ROOT, "deployments", "public-keeper.json")));
  const tg = new TelegramApi(token, undefined, process.env.TELEGRAM_API_BASE || undefined);

  const me = await tg.getMe();
  const listed = (readJson(join(ROOT, "deployments", "alerts.json")) as { bot?: string } | null)?.bot;
  if (listed && me.username && listed.toLowerCase() !== me.username.toLowerCase()) emit("warn", "deployments/alerts.json names another bot", { listed, bot: me.username });
  await tg.setMyCommands(COMMANDS).catch((e) => emit("warn", "setMyCommands failed", { error: errText(e) }));

  const bot = new AlertBot({
    tg,
    source: chainAlertSource(chain, pools),
    subs: adoptSubs(readJson(subsPath)),
    state: adoptAlertState(readJson(statePath)),
    saveSubs: (s) => writeJson(subsPath, s),
    saveState: (s) => writeJson(statePath, s),
    log: (msg, f) => emit("info", msg, f),
    keeperName: (g) => keepers.find((k) => k.keeper === g)?.name,
    txUrl: (h) => core.txLink(chain, h),
  });
  emit("info", "start", { bot: me.username, pools: pools.map((p) => ({ name: p.name, guard: p.st.contracts.guard })), chats: Object.keys(bot.subs.chats).length, accounts: watchers(bot.subs).size, dir: DIR });

  // Telegram: one long poll after another. A 409 means another getUpdates
  // (a second copy of this service) or a webhook is set.
  const telegramLoop = async () => {
    for (;;) {
      try {
        await bot.pollTelegram(POLL_TIMEOUT_S);
      } catch (e) {
        const retryS = e instanceof TelegramError && e.retryAfter ? e.retryAfter : 5;
        emit("warn", "getUpdates failed", { error: errText(e) });
        await sleep(retryS * 1000);
      }
    }
  };

  // Operator requests: inbox/<id>.json {op: "watch", chat, account}; the reply goes to inbox/<id>.result.
  const inbox = async () => {
    for (const f of readdirSync(join(DIR, "inbox")).filter((n) => n.endsWith(".json"))) {
      const path = join(DIR, "inbox", f);
      const req = readJson(path) as { op?: string; chat?: string; account?: string } | null;
      rmSync(path, { force: true });
      let result: unknown;
      if (req?.op === "watch" && req.chat && req.account) result = await bot.operatorWatch(String(req.chat), String(req.account));
      else if (req?.op === "list") result = { chats: bot.subs.chats };
      else result = { error: "unknown request" };
      writeJson(path.replace(/\.json$/, ".result"), result);
    }
  };

  const chainLoop = async () => {
    let lastCondition = 0;
    let lastAlive = Date.now();
    for (;;) {
      const t = Date.now();
      try {
        await inbox();
      } catch (e) {
        emit("warn", "inbox failed", { error: errText(e) });
      }
      try {
        await bot.rescueTick();
      } catch (e) {
        emit("warn", "rescue scan failed", { error: errText(e) });
      }
      if (t - lastCondition >= CONDITION_EVERY_MS) {
        lastCondition = t;
        try {
          await bot.conditionTick();
        } catch (e) {
          emit("warn", "condition check failed", { error: errText(e) });
        }
      }
      if (t - lastAlive >= ALIVE_EVERY_MS) {
        lastAlive = t;
        emit("info", "alive", { chats: Object.keys(bot.subs.chats).length, accounts: watchers(bot.subs).size, next: bot.state.next });
      }
      await sleep(Math.max(0, RESCUE_EVERY_MS - (Date.now() - t)));
    }
  };

  await Promise.all([telegramLoop(), chainLoop()]);
}

main().catch((e) => {
  emit("error", `fatal: ${errText(e)}`);
  process.exit(1);
});
