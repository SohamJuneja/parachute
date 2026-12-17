// npm run price -- 0.245
//
// Sets the demo oracle's XLM price and prints both accounts' HF. demo_oracle
// is permissionless on purpose (contracts/mocks/demo_oracle), so any funded
// key could do this; the script uses the admin key from .keys/.
//
// demo_oracle stamps each price when it is set and the pool rejects prices
// older than 24h (Blend v2.0.0 pool/src/pool/pool.rs:126-128), so this also
// re-stamps PUSD at $1.00.

import { ensureFreshPrices, PUSD_PRICE, parse7, printHealth } from "./lib/demo.ts";
import { fmt7, invoke, loadKey, loadState, sv, txLink } from "./lib/net.ts";

async function main(): Promise<void> {
  const arg = process.argv[2];
  if (!arg) throw new Error("usage: npm run price -- <xlm price in USD, e.g. 0.245>");
  const price = parse7(arg);
  if (price <= 0n) throw new Error("price must be positive");
  const st = loadState();
  if (!st?.contracts.demo_oracle) throw new Error("no deployments/testnet.json: run npm run setup:testnet first");
  const admin = loadKey("admin");
  if (!admin) throw new Error("no .keys/admin.json");

  await ensureFreshPrices(st, admin);
  const oracle = st.contracts.demo_oracle;
  const xlm = await invoke(admin, oracle, "set_price", [sv.addr(st.assets.xlm!.sac), sv.i128(price)]);
  console.log(`XLM -> $${fmt7(price)}  ${txLink(xlm.hash)}`);
  const pusd = await invoke(admin, oracle, "set_price", [sv.addr(st.assets.pusd!.sac), sv.i128(PUSD_PRICE)]);
  console.log(`PUSD re-stamped at $${fmt7(PUSD_PRICE)}  ${txLink(pusd.hash)}`);
  await printHealth(st, "Health factors");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
