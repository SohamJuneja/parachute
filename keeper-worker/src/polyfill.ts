// @stellar/stellar-sdk expects a global Buffer (as in web/src/polyfills.ts).
// Workers provide node:buffer with the nodejs_compat flag
// (https://developers.cloudflare.com/workers/runtime-apis/nodejs/).
import { Buffer } from "node:buffer";

const g = globalThis as unknown as { Buffer?: typeof Buffer };
g.Buffer ??= Buffer;
