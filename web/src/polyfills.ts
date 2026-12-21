// @stellar/stellar-sdk expects Node's Buffer; the `buffer` package provides it in the browser.
import { Buffer } from "buffer";

const g = globalThis as unknown as { Buffer?: typeof Buffer };
g.Buffer ??= Buffer;
