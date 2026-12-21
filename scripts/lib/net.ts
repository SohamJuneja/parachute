// Testnet plumbing for the CLI scripts: keys and deployment state on disk,
// plus the shared network code from packages/core bound to the testnet chain.
// The signatures here are the CLI's (no Chain argument), so the scripts
// read the same as before the code moved into packages/core.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, Networks, type TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import * as core from "../../packages/core/src/index.ts";
import type { CustomSigner, Deployment, InvokeOpts, Sent } from "../../packages/core/src/index.ts";

export { fmt7, REQ, request, S7, sha256, sv, TxFailed } from "../../packages/core/src/index.ts";
export type { CustomSigner, Deployment, InvokeOpts, Sent, UserRecord } from "../../packages/core/src/index.ts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
export const PASSPHRASE = Networks.TESTNET;
export const EXPLORER = "https://stellar.expert/explorer/testnet";

export const KEYS_DIR = join(ROOT, ".keys");
export const STATE_FILE = join(ROOT, "deployments", "testnet.json");

export const log = (msg: string): void => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

/** The testnet chain the CLI uses: timestamped progress lines, plain result lines. */
export const chain = core.makeChain({ rpcUrl: RPC_URL, passphrase: PASSPHRASE, explorer: EXPLORER, log, print: (m) => console.log(m) });
export const server = chain.server;
export const txLink = (hash: string): string => core.txLink(chain, hash);

// ---------- keys ----------

export function loadKey(name: string): Keypair | undefined {
  const f = join(KEYS_DIR, `${name}.json`);
  if (!existsSync(f)) return undefined;
  return Keypair.fromSecret(JSON.parse(readFileSync(f, "utf8")).secret);
}

export function createKey(name: string): Keypair {
  mkdirSync(KEYS_DIR, { recursive: true });
  const kp = Keypair.random();
  writeFileSync(join(KEYS_DIR, `${name}.json`), JSON.stringify({ publicKey: kp.publicKey(), secret: kp.secret() }, null, 2), {
    mode: 0o600,
  });
  return kp;
}

// ---------- state ----------

export function loadState(): Deployment | undefined {
  if (!existsSync(STATE_FILE)) return undefined;
  return { ...newState(), ...(JSON.parse(readFileSync(STATE_FILE, "utf8")) as Partial<Deployment>) } as Deployment;
}

export function saveState(s: Deployment): void {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  s.updatedAt = new Date().toISOString();
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2) + "\n");
}

export function newState(): Deployment {
  return {
    network: { rpc: RPC_URL, passphrase: PASSPHRASE },
    runId: randomBytes(8).toString("hex"),
    createdAt: new Date().toISOString(),
    accounts: {},
    assets: {},
    wasm: {},
    deployedWasm: {},
    contracts: {},
    users: {},
    txs: {},
    done: {},
  };
}

// ---------- core, bound to the testnet chain ----------

export const contractIdFor = (deployer: string, salt: Uint8Array): string => core.contractIdFor(chain, deployer, salt);
export const saltFor = (runId: string, name: string) => core.sha256(`parachute:${runId}:${name}`);
export const contractExists = (id: string): Promise<boolean> => core.contractExists(chain, id);
export const wasmExists = (hash: Uint8Array): Promise<boolean> => core.wasmExists(chain, hash);
export const accountOwnerSigner = (owner: Keypair): CustomSigner => core.accountOwnerSigner(chain, owner);
export const invokeOp = (source: Keypair, op: xdr.Operation, label: string, opts: InvokeOpts = {}): Promise<Sent> =>
  core.invokeOp(chain, source, op, label, opts);
export const sendAndPoll = (tx: ReturnType<TransactionBuilder["build"]>, label: string): Promise<Sent> => core.sendAndPoll(chain, tx, label);
export const invoke = (source: Keypair, contract: string, method: string, args: xdr.ScVal[], opts: InvokeOpts = {}): Promise<Sent> =>
  core.invoke(chain, source, contract, method, args, opts);
export const read = <T = unknown>(source: string, contract: string, method: string, args: xdr.ScVal[] = []): Promise<T> =>
  core.read<T>(chain, source, contract, method, args);
export const classic = (source: Keypair, ops: xdr.Operation[], label: string, extraSigners: Keypair[] = []): Promise<Sent> =>
  core.classic(chain, source, ops, label, extraSigners);
export const accountExists = (g: string): Promise<boolean> => core.accountExists(chain, g);
export const nativeSac = (): string => core.nativeSac(chain);
export const deployContract = (deployer: Keypair, wasmHashHex: string, salt: Uint8Array, args: xdr.ScVal[], label: string) =>
  core.deployContract(chain, deployer, wasmHashHex, salt, args, label);
