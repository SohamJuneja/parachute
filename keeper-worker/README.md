# Public keeper (Cloudflare Worker)

The same keeper run as `npm run keeper` (`packages/core/src/keeper-run.ts`), on a cron every minute, with Workers KV as its memory. `GET /status` returns the status record (CORS open); the site's badge reads it.

Every address comes from `deployments/testnet.json`, bundled when the Worker is built: after a contract redeploy, deploy the Worker again. A new guard address starts a fresh state.

## Local

```sh
npm ci
# put KEEPER_SECRET=<funded testnet secret> in keeper-worker/.dev.vars (gitignored)
npm run dev -w keeper-worker                          # http://127.0.0.1:8787
curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled"  # one cron run (local dev does not run crons by itself)
curl http://127.0.0.1:8787/status
node keeper-worker/scripts/drill.ts --status http://127.0.0.1:8787/status \
  --trigger "http://127.0.0.1:8787/cdn-cgi/local/scheduled" --keys <dir with admin.json, user_owner.json>
```

`drill.ts` opens one protected account, moves the shared demo oracle to $0.245 under its lock, and waits for the keeper to rescue it. It moves real testnet prices for a minute or two, so any other protected account under its trigger at $0.245 is rescued too.

`node keeper-worker/scripts/run-local.ts` runs the same code in Node and prints its CPU time.

## Deploy

```sh
npx wrangler login
npx wrangler secret put KEEPER_SECRET -c keeper-worker/wrangler.jsonc   # paste the secret; it is never in the repo
npm run deploy -w keeper-worker
```

Then put the Worker's `/status` URL in `deployments/public-keeper.json` (`statusUrl`) and rebuild the site.

## Limits

From https://developers.cloudflare.com/workers/platform/limits/ and https://developers.cloudflare.com/kv/platform/limits/:

| | Workers Free | Workers Paid |
|---|---|---|
| CPU per cron run | 10 ms | 30 s default |
| Subrequests per run | 50 | 10,000 |
| KV writes per day | 1,000 | unlimited |

Measured in Node (`scripts/run-local.ts`, warm, 2026-12-24, 34 accounts): about 80 to 190 ms of CPU per run, mostly building and parsing simulations, before any rescue. That is over the Free plan's 10 ms. On Paid, set `SUBREQUEST_BUDGET` to `1000` in `wrangler.jsonc` so every account is checked every run; on Free, `45` checks a rotating subset and leaves room for one rescue, and `STATE_WRITE_MIN_INTERVAL_S` must be about `110` to stay under 1,000 KV writes a day.
