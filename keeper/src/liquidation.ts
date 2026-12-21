// The liquidator lives in packages/core/src/liquidation.ts (shared with the
// web demo); this binds it to the testnet chain and reads MIN_PROFIT_USD.

import type { Keypair } from "@stellar/stellar-sdk";
import * as core from "../../packages/core/src/liquidation.ts";
import { chain, type Deployment } from "../../scripts/lib/net.ts";

export { decodeAuction, fmtTokens, USER_LIQUIDATION } from "../../packages/core/src/liquidation.ts";
export type { Created, Filled, PassResult } from "../../packages/core/src/liquidation.ts";

/** MIN_PROFIT_USD from the environment, default 0.50, as 7-decimal USD. */
export const minProfitFromEnv = (): bigint => core.parseMinProfit(process.env.MIN_PROFIT_USD ?? "0.50");

export const printFill = (f: core.Filled): void => core.printFill(chain, f);

export class Liquidator extends core.Liquidator {
  constructor(st: Deployment, kp: Keypair, minProfit: bigint) {
    super(chain, st, kp, minProfit);
  }
}
