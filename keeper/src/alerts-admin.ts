// node keeper/src/alerts-admin.ts watch <chat id> <account> | list
//
// Operator requests to the running alerts service (keeper/src/alerts-service.ts),
// run as root on the VM (deploy/azure/alerts-watch.sh, through Run Command).
// It drops a request into ALERTS_DIR/inbox and waits for the service's
// answer, so the service stays the only writer of the subscriptions file.
// "watch" is what /watch from that chat would do; the chat is told.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DIR = process.env.ALERTS_DIR ?? "/var/lib/parachute-alerts";
const WAIT_MS = 60_000;

const [op, chat, account] = process.argv.slice(2);
if (!(op === "list" || (op === "watch" && /^-?\d{1,20}$/.test(chat ?? "") && /^C[A-Z2-7]{55}$/.test(account ?? "")))) {
  console.error("usage: alerts-admin.ts watch <chat id> <C... account> | list");
  process.exit(2);
}
const id = `${Date.now()}-${randomBytes(4).toString("hex")}`;
const req = join(DIR, "inbox", `${id}.json`);
const res = join(DIR, "inbox", `${id}.result`);
writeFileSync(`${req}.tmp`, JSON.stringify({ op, chat, account }), { mode: 0o600 });
// The service reads *.json only, and a rename makes the request appear whole.
renameSync(`${req}.tmp`, req);

const t0 = Date.now();
while (!existsSync(res)) {
  if (Date.now() - t0 > WAIT_MS) {
    rmSync(req, { force: true });
    console.error(`no answer from the alerts service within ${WAIT_MS / 1000} s (is parachute-alerts running?)`);
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 500));
}
const out = readFileSync(res, "utf8");
rmSync(res, { force: true });
console.log(out.trim());
const r = JSON.parse(out) as { changed?: boolean; reply?: string; error?: string };
if (op === "watch" && !r.changed && !/^Already watching/.test(r.reply ?? "")) process.exit(1);
