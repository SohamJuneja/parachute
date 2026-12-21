// Market reads, health factor and equity live in packages/core/src/market.ts
// (shared with the web demo); these bind them to the testnet chain.

import type { Market } from "../../packages/core/src/auction.ts";
import * as core from "../../packages/core/src/market.ts";
import { chain, type Deployment } from "../../scripts/lib/net.ts";

export { equityAfterFill } from "../../packages/core/src/market.ts";
export type { Equity, Positions } from "../../packages/core/src/market.ts";

export const readMarket = (st: Deployment, source: string): Promise<Market> => core.readMarket(chain, st, source);
export const healthFactor = (st: Deployment, source: string, account: string, m?: Market): Promise<bigint> => core.healthFactor(chain, st, source, account, m);
export const readPositions = (st: Deployment, source: string, account: string): Promise<core.Positions> => core.readPositions(chain, st, source, account);
export const equity = (st: Deployment, source: string, account: string, xlmPrice?: bigint, m?: Market): Promise<core.Equity> =>
  core.equity(chain, st, source, account, xlmPrice, m);
