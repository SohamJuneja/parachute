// Blend's testnet faucet: GET <faucet>/getAssets?userId=<G> returns a
// transaction (trustlines and payments of Blend's testnet assets) for that
// account to sign (blend-ui src/contexts/wallet.tsx:809-837).

import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import * as core from "../../packages/core/src/index.ts";
import { chain, PASSPHRASE } from "./net.ts";

export const BLEND_FAUCET = "https://ewqw4hx7oa.execute-api.us-east-1.amazonaws.com";

/** Asks the faucet for kp's assets, signs and sends its transaction; returns the transaction. */
export async function blendFaucet(kp: Keypair): Promise<core.Sent> {
  const res = await fetch(`${BLEND_FAUCET}/getAssets?userId=${kp.publicKey()}`);
  const body = await res.text();
  if (!res.ok) throw new Error(`Blend faucet: HTTP ${res.status}: ${body.slice(0, 200)}`);
  const tx = TransactionBuilder.fromXDR(body, PASSPHRASE);
  tx.sign(kp);
  return core.sendAndPoll(chain, tx as Parameters<typeof core.sendAndPoll>[1], "Blend testnet faucet");
}
