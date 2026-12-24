// npm run mainnet:key: makes the mainnet key in .keys/mainnet.json (gitignored)
// unless it exists, and prints only its public G address. The secret is never
// printed; the file is written with mode 0600 (scripts/lib/net.ts createKey).

import { createKey, loadKey } from "../lib/net.ts";

const had = loadKey("mainnet");
const kp = had ?? createKey("mainnet");
console.log(`${had ? "existing" : "new"} mainnet key in .keys/mainnet.json: ${kp.publicKey()}`);
