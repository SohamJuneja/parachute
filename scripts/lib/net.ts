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
/** Static infra, committed (contracts, assets, wasm hashes, admin/issuer/lender public keys). */
export const STATE_FILE = join(ROOT, "deployments", "testnet.json");
/** Per-run state, gitignored: setup's user accounts, demo accounts, bot keys' public addresses, tx log, setup step flags. */
export const LOCAL_STATE_FILE = join(ROOT, "deployments", ".demo-state.json");

/** The stamp on progress lines: UTC wall-clock time unless a script sets its own (the demo uses seconds since its start). */
let stamp = (): string => new Date().toISOString().slice(11, 19);
/** Replaces the stamp on every log line, including the chain's retries and waits, so one run prints one format. */
export const setLogStamp = (f: () => string): void => {
  stamp = f;
};
export const log = (msg: string): void => console.log(`[${stamp()}] ${msg}`);

/** The testnet chain the CLI uses: timestamped progress lines, plain result lines. */
export const chain = core.makeChain({ rpcUrl: RPC_URL, passphrase: PASSPHRASE, explorer: EXPLORER, log, print: (m) => console.log(m), warn: (m) => log(`retrying: ${m}`) });
export const server = chain.server;
export const txLink = (hash: string): string => core.txLink(chain, hash);

// ---------- keys ----------

export function loadKey(name: string): Keypair | undefined {
  const f = join(KEYS_DIR, `${name}.json`);
  if (!existsSync(f)) return undefined;
  return Keypair.fromSecret(JSON.parse(readFileSync(f, "utf8")).secret);
}

/**
 * The maintainer's .keys/<role>.json for every role when all of them are
 * there; otherwise, as on a fresh clone, a throwaway key per role that
 * friendbot funds (npm run demo does the same). The demo oracle's set_price is
 * open to whoever holds its lock, so any funded key can move the price.
 */
export async function savedOrThrowawayKeys<R extends string>(roles: readonly R[], fund: (address: string) => Promise<{ txHash: string }>, say: (m: string) => void): Promise<{ keys: Record<R, Keypair>; saved: boolean }> {
  const saved = roles.map((r) => loadKey(r));
  if (saved.every((k) => k !== undefined)) return { keys: Object.fromEntries(roles.map((r, i) => [r, saved[i]!])) as Record<R, Keypair>, saved: true };
  say(`no .keys/ here: using ${roles.length} throwaway testnet keys funded by friendbot (${roles.join(", ")})`);
  const keys = roles.map(() => Keypair.random());
  const funded = await Promise.all(keys.map((k) => fund(k.publicKey())));
  roles.forEach((r, i) => say(`  friendbot funded ${r} ${keys[i]!.publicKey()}: tx ${funded[i]!.txHash}`));
  return { keys: Object.fromEntries(roles.map((r, i) => [r, keys[i]!])) as Record<R, Keypair>, saved: false };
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
  const fresh = newState();
  const stat = { ...fresh, ...(JSON.parse(readFileSync(STATE_FILE, "utf8")) as Partial<Deployment>) };
  const local = existsSync(LOCAL_STATE_FILE) ? (JSON.parse(readFileSync(LOCAL_STATE_FILE, "utf8")) as core.LocalState) : {};
  // A pre-split testnet.json still carries per-run fields; they count as local until the next save.
  const legacy = stat as Partial<Deployment>;
  return core.mergeDeployment(stat, {
    accounts: { ...legacy.accounts, ...local.accounts },
    contracts: { ...legacy.contracts, ...local.contracts },
    deployedWasm: { ...legacy.deployedWasm, ...local.deployedWasm },
    users: local.users ?? legacy.users,
    demo: local.demo ?? legacy.demo,
    txs: local.txs ?? legacy.txs,
    done: local.done ?? legacy.done,
    updatedAt: local.updatedAt ?? legacy.updatedAt,
  });
}

/** Writes the per-run state, and the static file only when the infra itself changed. */
export function saveState(s: Deployment): void {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  s.updatedAt = new Date().toISOString();
  const { static: stat, local } = core.splitDeployment(s);
  const staticText = JSON.stringify(stat, null, 2) + "\n";
  // A Windows checkout with core.autocrlf has CRLF line endings: compare without them, so an unchanged file is not rewritten (and git status stays clean).
  if (!existsSync(STATE_FILE) || readFileSync(STATE_FILE, "utf8").replace(/\r\n/g, "\n") !== staticText) writeFileSync(STATE_FILE, staticText);
  writeFileSync(LOCAL_STATE_FILE, JSON.stringify(local, null, 2) + "\n");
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

/** One line for any failure (core.describeError), contract errors named from the current deployment. */
export function explain(e: unknown): string {
  let st: Deployment | undefined;
  try {
    st = loadState();
  } catch {
    st = undefined;
  }
  return core.describeError(e, st ? new core.ErrorNamer(st) : undefined);
}
