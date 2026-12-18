// Testnet plumbing shared by the setup and price scripts.
//
// SDK facts used here (@stellar/stellar-sdk 17.4.0, paths under
// node_modules/@stellar/stellar-sdk/lib/esm):
// - rpc.Server.simulateTransaction(tx, addlResources?, authMode?) with authMode
//   "enforce" | "record" | "record_allow_nonroot" (rpc/server.d.ts:732, rpc/api.d.ts:443)
// - assembleTransaction keeps auth entries already on the op and ignores the
//   simulated ones (rpc/transaction.js:80-87)
// - authorizeEntry accepts a callback returning { signatureScVal } for custom
//   accounts and writes that ScVal verbatim (base/auth.d.ts:1-40)
// - rpc.Server.fundAddress funds G and C addresses through friendbot (rpc/server.d.ts:894-920)

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Account,
  Address,
  Asset,
  authorizeEntry,
  BASE_FEE,
  Contract,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
export const PASSPHRASE = Networks.TESTNET;
export const server = new rpc.Server(RPC_URL);
export const EXPLORER = "https://stellar.expert/explorer/testnet";

export const S7 = 10_000_000n;
export const KEYS_DIR = join(ROOT, ".keys");
export const STATE_FILE = join(ROOT, "deployments", "testnet.json");

export const sha256 = (b: Uint8Array | string): Buffer => createHash("sha256").update(b).digest();
export const txLink = (hash: string): string => `${EXPLORER}/tx/${hash}`;
export const fmt7 = (v: bigint): string => {
  const neg = v < 0n;
  const a = neg ? -v : v;
  return `${neg ? "-" : ""}${a / S7}.${(a % S7).toString().padStart(7, "0")}`;
};
export const log = (msg: string): void => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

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

export type UserRecord = { account: string; owner: string; delegate: string | null; guard: Record<string, string> | null };

export type Deployment = {
  network: { rpc: string; passphrase: string };
  runId: string;
  createdAt: string;
  updatedAt?: string;
  accounts: Record<string, string>;
  assets: Record<string, { code: string; issuer?: string; sac: string }>;
  wasm: Record<string, string>;
  /** wasm hash each contract was deployed with */
  deployedWasm: Record<string, string>;
  contracts: Record<string, string>;
  users: Record<string, UserRecord>;
  /** The latest `npm run demo` accounts (fresh each run). */
  demo?: { id: string; mode: string; startedAt: string; users: Record<string, UserRecord> };
  txs: Record<string, string>;
  done: Record<string, boolean>;
};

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

// ---------- ScVal helpers ----------

export const sv = {
  addr: (a: string): xdr.ScVal => new Address(a).toScVal(),
  i128: (v: bigint): xdr.ScVal => nativeToScVal(v, { type: "i128" }),
  u32: (v: number): xdr.ScVal => xdr.ScVal.scvU32(v),
  bool: (v: boolean): xdr.ScVal => xdr.ScVal.scvBool(v),
  str: (v: string): xdr.ScVal => nativeToScVal(v, { type: "string" }),
  bytes: (v: Uint8Array): xdr.ScVal => xdr.ScVal.scvBytes(v),
  void: (): xdr.ScVal => xdr.ScVal.scvVoid(),
  vec: (items: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(items),
  /** A #[contracttype] struct: a map keyed by field-name symbols, sorted. */
  struct: (fields: Record<string, xdr.ScVal>): xdr.ScVal =>
    xdr.ScVal.scvMap(
      Object.keys(fields)
        .sort()
        .map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })),
    ),
};

// ---------- contract ids ----------

/** Contract ID for `createCustomContract` from `deployer` with `salt`. */
export function contractIdFor(deployer: string, salt: Uint8Array): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: sha256(PASSPHRASE),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(deployer).toScAddress(), salt }),
      ),
    }),
  );
  return StrKey.encodeContract(sha256(preimage.toXDR()));
}

export const saltFor = (runId: string, name: string): Buffer => sha256(`parachute:${runId}:${name}`);

export async function contractExists(id: string): Promise<boolean> {
  const res = await server.getLedgerEntries(new Contract(id).getFootprint());
  return res.entries.length > 0;
}

export async function wasmExists(hash: Buffer): Promise<boolean> {
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash }));
  const res = await server.getLedgerEntries(key);
  return res.entries.length > 0;
}

// ---------- transactions ----------

/** Signs the given auth entry for a custom account (signature shape is the account's own). */
export type CustomSigner = (entry: xdr.SorobanAuthorizationEntry, validUntil: number) => Promise<xdr.SorobanAuthorizationEntry>;

/**
 * Owner path of contracts/account: `Signature = Option<BytesN<64>>`, so the
 * signature is a bare scvBytes(64) holding ed25519(owner, payload). The payload
 * is sha256 of the entry's HashIdPreimage, which the SDK builds and hashes for
 * us; for V2 / with-delegates credentials it is the address-bound preimage
 * (soroban-env-host 30.0.1 src/auth.rs:2702-2729).
 */
export function accountOwnerSigner(owner: Keypair): CustomSigner {
  return (entry, validUntil) =>
    authorizeEntry(
      entry,
      async (_preimage, payload) => ({ signatureScVal: xdr.ScVal.scvBytes(owner.sign(Buffer.from(payload))) }),
      validUntil,
      PASSPHRASE,
    );
}

export type Sent = { hash: string; ledger: number; ret: xdr.ScVal | undefined; feeCharged: string };

export type InvokeOpts = {
  /** custom-account signers by contract address */
  custom?: Record<string, CustomSigner>;
  /** extra G-account signers for address credentials (not the tx source) */
  keys?: Keypair[];
};

function simError(sim: rpc.Api.SimulateTransactionResponse): string | undefined {
  return rpc.Api.isSimulationError(sim) ? sim.error : undefined;
}

/** Simulates, signs any address auth, re-simulates in enforce mode, submits, and polls. */
export async function invokeOp(source: Keypair, op: xdr.Operation, label: string, opts: InvokeOpts = {}): Promise<Sent> {
  const seq = (await server.getAccount(source.publicKey())).sequenceNumber();
  // build() increments the Account's sequence, so each build gets a fresh copy.
  const build = (o: xdr.Operation) =>
    new TransactionBuilder(new Account(source.publicKey(), seq), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
      .addOperation(o)
      .setTimeout(300)
      .build();

  const tx = build(op);
  const sim = await server.simulateTransaction(tx);
  const err = simError(sim);
  if (err) throw new Error(`${label}: simulation failed\n${err}`);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`${label}: simulation needs restore`);

  let finalTx = tx;
  let finalSim = sim;
  const entries = sim.result?.auth ?? [];
  const needsSigning = entries.some((e) => e.credentials.type !== "sorobanCredentialsSourceAccount");
  if (needsSigning) {
    const validUntil = sim.latestLedger + 120;
    const signed: xdr.SorobanAuthorizationEntry[] = [];
    for (const e of entries) {
      if (e.credentials.type === "sorobanCredentialsSourceAccount") {
        signed.push(e);
        continue;
      }
      const credAddr = Address.fromScAddress((e.credentials.value as xdr.SorobanAddressCredentials).address).toString();
      const custom = opts.custom?.[credAddr];
      const kp = opts.keys?.find((k) => k.publicKey() === credAddr);
      if (custom) signed.push(await custom(e, validUntil));
      else if (kp) signed.push(await authorizeEntry(e, kp, validUntil, PASSPHRASE));
      else throw new Error(`${label}: no signer for auth address ${credAddr}`);
    }
    const ihf = tx.operations[0] as unknown as { func: xdr.HostFunction };
    finalTx = build(Operation.invokeHostFunction({ func: ihf.func, auth: signed }));
    const sim2 = await server.simulateTransaction(finalTx, undefined, "enforce");
    const err2 = simError(sim2);
    if (err2) throw new Error(`${label}: enforce-mode simulation failed\n${err2}`);
    if (!rpc.Api.isSimulationSuccess(sim2)) throw new Error(`${label}: enforce-mode simulation needs restore`);
    finalSim = sim2;
  }

  const ready = rpc.assembleTransaction(finalTx, finalSim).build();
  ready.sign(source);
  return sendAndPoll(ready, label);
}

/** A failed submission, with the diagnostic events needed to name the error. */
export class TxFailed extends Error {
  readonly hash: string | undefined;
  readonly events: xdr.DiagnosticEvent[];
  constructor(message: string, hash: string | undefined, events: xdr.DiagnosticEvent[]) {
    super(message);
    this.hash = hash;
    this.events = events;
  }
}

export async function sendAndPoll(tx: ReturnType<TransactionBuilder["build"]>, label: string): Promise<Sent> {
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    const events = sent.diagnosticEvents ?? [];
    throw new TxFailed(`${label}: send ${sent.status}: ${sent.errorResult ? sent.errorResult.toXDR("base64") : ""}`, sent.hash, events);
  }
  const res = await server.pollTransaction(sent.hash, { attempts: 60, sleepStrategy: () => 1000 });
  if (res.status !== "SUCCESS") {
    const events = "diagnosticEventsXdr" in res && res.diagnosticEventsXdr ? res.diagnosticEventsXdr : [];
    throw new TxFailed(`${label}: tx ${sent.hash} ${res.status}`, sent.hash, events);
  }
  return {
    hash: sent.hash,
    ledger: res.ledger,
    ret: res.returnValue,
    feeCharged: res.resultXdr.feeCharged.toString(),
  };
}

export async function invoke(source: Keypair, contract: string, method: string, args: xdr.ScVal[], opts: InvokeOpts = {}): Promise<Sent> {
  return invokeOp(source, new Contract(contract).call(method, ...args), `${method}@${contract.slice(0, 6)}`, opts);
}

/** Read-only call through simulation. */
export async function read<T = unknown>(source: string, contract: string, method: string, args: xdr.ScVal[] = []): Promise<T> {
  const account = await server.getAccount(source);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  const err = simError(sim);
  if (err) throw new Error(`read ${method}: ${err}`);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`read ${method}: no result`);
  return scValToNative(sim.result.retval) as T;
}

/** Classic transaction with one or more operations. */
export async function classic(source: Keypair, ops: xdr.Operation[], label: string, extraSigners: Keypair[] = []): Promise<Sent> {
  const account = await server.getAccount(source.publicKey());
  const b = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE }).setTimeout(300);
  for (const op of ops) b.addOperation(op);
  const tx = b.build();
  tx.sign(source, ...extraSigners);
  return sendAndPoll(tx, label);
}

export async function accountExists(g: string): Promise<boolean> {
  try {
    await server.getAccount(g);
    return true;
  } catch {
    return false;
  }
}

export const nativeSac = (): string => Asset.native().contractId(PASSPHRASE);

/** Deploys `wasmHashHex` from `deployer` with `salt` unless that contract already exists. */
export async function deployContract(
  deployer: Keypair,
  wasmHashHex: string,
  salt: Buffer,
  args: xdr.ScVal[],
  label: string,
): Promise<{ id: string; hash?: string }> {
  const id = contractIdFor(deployer.publicKey(), salt);
  if (await contractExists(id)) return { id };
  const op = Operation.createCustomContract({
    address: new Address(deployer.publicKey()),
    wasmHash: Buffer.from(wasmHashHex, "hex"),
    salt,
    constructorArgs: args,
  });
  const r = await invokeOp(deployer, op, label);
  return { id, hash: r.hash };
}

/** A Blend `Request` struct (pool/src/pool/actions.rs:12-18). */
export const request = (type: number, asset: string, amount: bigint): xdr.ScVal =>
  sv.struct({ address: sv.addr(asset), amount: sv.i128(amount), request_type: sv.u32(type) });

/** Blend request types (pool/src/pool/actions.rs:23-34). */
export const REQ = {
  SUPPLY: 0,
  WITHDRAW: 1,
  SUPPLY_COLLATERAL: 2,
  WITHDRAW_COLLATERAL: 3,
  BORROW: 4,
  REPAY: 5,
  FILL_USER_LIQUIDATION: 6,
  DELETE_LIQUIDATION: 9,
} as const;
