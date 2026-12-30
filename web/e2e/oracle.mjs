// The oracle check in the /protect e2e (protect.mjs): what the dashboard says
// with the live providers, and what it says when they agree with the pool.
//
// The demo oracle never follows the market, so on testnet the page always says
// it is off, as expected there. To see the agreeing line too,
// marketFollowsPool() answers the page's reads of the three providers' XLM
// price with the demo oracle's own price, read at that moment (another
// visitor's crash can move it at any time): each request still goes to the RPC,
// and only the returned value in its reply is replaced. The pool, its oracle
// and the loan stay live.

import { readFileSync } from "node:fs";
import { Address, nativeToScVal, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

const core = await import("../../packages/core/src/index.ts");
const st = JSON.parse(readFileSync(new URL("../../deployments/testnet.json", import.meta.url), "utf8"));
const PASSPHRASE = st.network.passphrase;
const quiet = () => undefined;
const chain = core.makeChain({ rpcUrl: st.network.rpc, passphrase: PASSPHRASE, explorer: "", log: quiet, print: quiet, warn: quiet });
/** XLM on the demo oracle now, 7 decimals. */
const poolXlm = async () => BigInt((await core.view(chain, st.contracts.demo_oracle, "lastprice", [core.sep40Asset.stellar(st.assets.xlm.sac)])).price);
const REFLECTOR = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";
const REDSTONE = "CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3";
const CHAINLINK = "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4";

const struct = (o) =>
  xdr.ScVal.scvMap(
    Object.keys(o)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: o[k] })),
  );
const int = (v, type) => nativeToScVal(BigInt(v), { type });

/** The provider's answer with XLM at the pool's price, or null when the call is not one of its XLM reads. */
async function answer(call) {
  const now = Math.floor(Date.now() / 1000) - 30;
  const id = Address.fromScAddress(call.contractAddress).toString();
  const fn = String(call.functionName);
  const arg = call.args[0] ? scValToNative(call.args[0]) : undefined;
  if (id === REFLECTOR && fn === "lastprice" && arg[1] === "XLM") return struct({ price: int((await poolXlm()) * 10n ** 7n, "i128"), timestamp: int(now, "u64") });
  if (id === REDSTONE && fn === "read_price_data_for_feed" && arg === "XLM") {
    return struct({ price: int((await poolXlm()) * 10n, "u256"), package_timestamp: int(now * 1000, "u64"), write_timestamp: int(now * 1000, "u64") });
  }
  if (id === CHAINLINK && fn === "latest_round" && Buffer.from(arg).toString("hex").startsWith("017be2f5")) {
    return struct({ answer: int((await poolXlm()) * 10n ** 11n, "i256"), round_id: int(1, "u64"), timestamp: int(now, "u64") });
  }
  return null;
}

/** From now on the page sees every provider's XLM at the demo oracle's price. Returns how many replies it changed so far. */
export async function marketFollowsPool(page) {
  let changed = 0;
  await page.setRequestInterception(true);
  page.on("request", async (req) => {
    try {
      const body = req.method() === "POST" ? req.postData() : undefined;
      if (body?.includes('"simulateTransaction"')) {
        const op = TransactionBuilder.fromXDR(JSON.parse(body).params.transaction, PASSPHRASE).operations[0];
        const val = op.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract" ? await answer(op.func.value) : null;
        if (val) {
          const r = await fetch(req.url(), { method: "POST", headers: { "content-type": "application/json" }, body });
          const j = await r.json();
          j.result.results[0].xdr = val.toXDR("base64");
          changed++;
          return await req.respond({ status: 200, headers: { "content-type": "application/json", "access-control-allow-origin": "*" }, body: JSON.stringify(j) });
        }
      }
      await req.continue();
    } catch (e) {
      console.log(`  marketFollowsPool: ${e?.message ?? e}`);
      await req.continue().catch(() => undefined);
    }
  });
  return () => changed;
}

/** The dashboard's oracle check once it has a verdict: the verdict (one of `want`) and the visible text. */
export async function oracleShown(page, want = ["agree", "expected", "warning", "unknown"], timeout = 30_000) {
  await page.waitForFunction((w) => w.includes(document.querySelector('[data-testid="oracle-check"]')?.dataset.verdict), { timeout }, want);
  return page.$eval('[data-testid="oracle-check"]', (el) => ({ verdict: el.dataset.verdict, text: el.innerText.replace(/\s+/g, " "), boxed: el.classList.contains("off") }));
}
