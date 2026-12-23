// Parachute public keeper: a Cloudflare Worker.
//
// - Cron (wrangler.jsonc, every minute): one keeper run (packages/core/src/keeper-run.ts,
//   the same run as npm run keeper).
// - GET /status: the status record from KV, CORS open, for the web badge.
//
// Every address comes from deployments/testnet.json, bundled at build time:
// rebuild (wrangler deploy) after a redeploy of the contracts.
// The keeper's secret key is the Worker secret KEEPER_SECRET
// (npx wrangler secret put KEEPER_SECRET; locally keeper-worker/.dev.vars).

import "./polyfill.ts";
import deploymentJson from "../../deployments/testnet.json";
import type { StaticDeployment } from "../../packages/core/src/deployment.ts";
import { type KV, runOnce } from "../../packages/core/src/keeper-run.ts";
import { STATE_KEY, type State } from "../../packages/core/src/keeper-state.ts";

export type Env = {
  KEEPER_KV: KV;
  KEEPER_SECRET?: string;
  SUBREQUEST_BUDGET?: string;
  STATE_WRITE_MIN_INTERVAL_S?: string;
  MIN_FEE_MULTIPLE_BPS?: string;
};

type Ctx = { waitUntil(p: Promise<unknown>): void };

const deployment = deploymentJson as StaticDeployment;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function run(env: Env): Promise<void> {
  if (!env.KEEPER_SECRET) throw new Error("KEEPER_SECRET is not set (npx wrangler secret put KEEPER_SECRET)");
  await runOnce(deployment, env.KEEPER_KV, env.KEEPER_SECRET, {
    subrequestBudget: Number(env.SUBREQUEST_BUDGET ?? "45"),
    writeMinIntervalS: Number(env.STATE_WRITE_MIN_INTERVAL_S ?? "0"),
    minFeeMultipleBps: BigInt(env.MIN_FEE_MULTIPLE_BPS ?? "15000"),
    log: (m) => console.log(m),
  });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
    if (url.pathname === "/status") {
      const s = (await env.KEEPER_KV.get(STATE_KEY, "json")) as State | null;
      const now = Date.now();
      if (!s) return json({ online: false, reason: "no run recorded yet", now: new Date(now).toISOString() });
      const ageS = s.status.lastRun ? Math.round((now - Date.parse(s.status.lastRun)) / 1000) : null;
      return json({ ...s.status, now: new Date(now).toISOString(), ageS });
    }
    if (url.pathname === "/") {
      return new Response(
        `Parachute public keeper for guard ${deployment.contracts.guard} on ${deployment.network.passphrase}.\nGET /status for its status. Anyone can run a keeper: see the repo README.\n`,
        { headers: { ...CORS, "content-type": "text/plain; charset=utf-8" } },
      );
    }
    return json({ error: "not found" }, 404);
  },

  async scheduled(_c: unknown, env: Env, ctx: Ctx): Promise<void> {
    ctx.waitUntil(run(env));
  },
};
