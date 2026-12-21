// The rescue flow lives in packages/core/src/rescuer.ts (shared with the web
// demo); this binds it to the testnet chain for the CLI.

import type { Keypair } from "@stellar/stellar-sdk";
import { Keeper as CoreKeeper } from "../../packages/core/src/rescuer.ts";
import { chain, type Deployment } from "../../scripts/lib/net.ts";

export type { AccountConfig, Quote, Report, RescueResult, Watched } from "../../packages/core/src/rescuer.ts";

export class Keeper extends CoreKeeper {
  constructor(st: Deployment, kp: Keypair) {
    super(chain, st, kp);
  }
}
