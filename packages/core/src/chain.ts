// Network plumbing shared by the CLI (Node) and the web demo (browser).
// Nothing here touches the file system or process: every call takes a Chain.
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

import {
  Account,
  Address,
  Asset,
  authorizeEntry,
  BASE_FEE,
  Contract,
  hash,
  type Keypair,
  nativeToScVal,
  Operation,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

export type Chain = {
  server: rpc.Server;
  passphrase: string;
  /** e.g. https://stellar.expert/explorer/testnet */
  explorer: string;
  /** progress lines (the CLI prefixes a time) */
  log: (msg: string) => void;
  /** result lines printed as they are */
  print: (msg: string) => void;
};

export function makeChain(o: { rpcUrl: string; passphrase: string; explorer: string; log?: (m: string) => void; print?: (m: string) => void }): Chain {
  return {
    server: new rpc.Server(o.rpcUrl),
    passphrase: o.passphrase,
    explorer: o.explorer,
    log: o.log ?? ((m) => console.log(m)),
    print: o.print ?? ((m) => console.log(m)),
  };
}

export const S7 = 10_000_000n;

export const sha256 = (b: Uint8Array | string): Buffer => Buffer.from(hash(typeof b === "string" ? Buffer.from(b, "utf8") : Buffer.from(b)));
export const txLink = (c: Chain, txHash: string): string => `${c.explorer}/tx/${txHash}`;
export const fmt7 = (v: bigint): string => {
  const neg = v < 0n;
  const a = neg ? -v : v;
  return `${neg ? "-" : ""}${a / S7}.${(a % S7).toString().padStart(7, "0")}`;
};

/** 7-decimal fixed point from a decimal string, exactly (no floats). */
export function parse7(s: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(s.trim());
  if (!m) throw new Error(`expected a price with at most 7 decimals, got "${s}"`);
  return BigInt(m[1]!) * S7 + BigInt((m[2] ?? "").padEnd(7, "0") || "0");
}

// ---------- ScVal helpers ----------

export const sv = {
  addr: (a: string): xdr.ScVal => new Address(a).toScVal(),
  i128: (v: bigint): xdr.ScVal => nativeToScVal(v, { type: "i128" }),
  u32: (v: number): xdr.ScVal => xdr.ScVal.scvU32(v),
  bool: (v: boolean): xdr.ScVal => xdr.ScVal.scvBool(v),
  str: (v: string): xdr.ScVal => nativeToScVal(v, { type: "string" }),
  bytes: (v: Uint8Array): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(v)),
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

// ---------- contract ids ----------

/** Contract ID for `createCustomContract` from `deployer` with `salt`. */
export function contractIdFor(c: Chain, deployer: string, salt: Uint8Array): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: sha256(c.passphrase),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(deployer).toScAddress(), salt: Buffer.from(salt) }),
      ),
    }),
  );
  return StrKey.encodeContract(sha256(preimage.toXDR()));
}

export async function contractExists(c: Chain, id: string): Promise<boolean> {
  const res = await c.server.getLedgerEntries(new Contract(id).getFootprint());
  return res.entries.length > 0;
}

export async function wasmExists(c: Chain, wasmHash: Uint8Array): Promise<boolean> {
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash) }));
  const res = await c.server.getLedgerEntries(key);
  return res.entries.length > 0;
}

export const nativeSac = (c: Chain): string => Asset.native().contractId(c.passphrase);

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
export function accountOwnerSigner(c: Chain, owner: Keypair): CustomSigner {
  return (entry, validUntil) =>
    authorizeEntry(
      entry,
      async (_preimage, payload) => ({ signatureScVal: xdr.ScVal.scvBytes(owner.sign(Buffer.from(payload))) }),
      validUntil,
      c.passphrase,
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

/** A failed simulation, with its events so callers can name the contract error. */
export class SimFailed extends Error {
  readonly events: xdr.DiagnosticEvent[];
  readonly text: string;
  constructor(message: string, text: string, events: xdr.DiagnosticEvent[]) {
    super(message);
    this.text = text;
    this.events = events;
  }
}

/** A failed submission, with the diagnostic events needed to name the error. */
export class TxFailed extends Error {
  readonly hash: string | undefined;
  readonly events: xdr.DiagnosticEvent[];
  constructor(message: string, txHash: string | undefined, events: xdr.DiagnosticEvent[]) {
    super(message);
    this.hash = txHash;
    this.events = events;
  }
}

/** Simulates, signs any address auth, re-simulates in enforce mode, submits, and polls. */
export async function invokeOp(c: Chain, source: Keypair, op: xdr.Operation, label: string, opts: InvokeOpts = {}): Promise<Sent> {
  const seq = (await c.server.getAccount(source.publicKey())).sequenceNumber();
  // build() increments the Account's sequence, so each build gets a fresh copy.
  const build = (o: xdr.Operation) =>
    new TransactionBuilder(new Account(source.publicKey(), seq), { fee: BASE_FEE, networkPassphrase: c.passphrase })
      .addOperation(o)
      .setTimeout(300)
      .build();

  const tx = build(op);
  const sim = await c.server.simulateTransaction(tx);
  const err = simError(sim);
  if (err) throw new SimFailed(`${label}: simulation failed\n${err}`, err, (sim as rpc.Api.SimulateTransactionErrorResponse).events ?? []);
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
      else if (kp) signed.push(await authorizeEntry(e, kp, validUntil, c.passphrase));
      else throw new Error(`${label}: no signer for auth address ${credAddr}`);
    }
    const ihf = tx.operations[0] as unknown as { func: xdr.HostFunction };
    finalTx = build(Operation.invokeHostFunction({ func: ihf.func, auth: signed }));
    const sim2 = await c.server.simulateTransaction(finalTx, undefined, "enforce");
    const err2 = simError(sim2);
    if (err2) throw new SimFailed(`${label}: enforce-mode simulation failed\n${err2}`, err2, (sim2 as rpc.Api.SimulateTransactionErrorResponse).events ?? []);
    if (!rpc.Api.isSimulationSuccess(sim2)) throw new Error(`${label}: enforce-mode simulation needs restore`);
    finalSim = sim2;
  }

  const ready = rpc.assembleTransaction(finalTx, finalSim).build();
  ready.sign(source);
  return sendAndPoll(c, ready, label);
}

export async function sendAndPoll(c: Chain, tx: ReturnType<TransactionBuilder["build"]>, label: string): Promise<Sent> {
  const sent = await c.server.sendTransaction(tx);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    const events = sent.diagnosticEvents ?? [];
    throw new TxFailed(`${label}: send ${sent.status}: ${sent.errorResult ? sent.errorResult.toXDR("base64") : ""}`, sent.hash, events);
  }
  const res = await c.server.pollTransaction(sent.hash, { attempts: 60, sleepStrategy: () => 1000 });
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

export function invoke(c: Chain, source: Keypair, contract: string, method: string, args: xdr.ScVal[], opts: InvokeOpts = {}): Promise<Sent> {
  return invokeOp(c, source, new Contract(contract).call(method, ...args), `${method}@${contract.slice(0, 6)}`, opts);
}

/** Read-only call through simulation. */
export async function read<T = unknown>(c: Chain, source: string, contract: string, method: string, args: xdr.ScVal[] = []): Promise<T> {
  const account = await c.server.getAccount(source);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: c.passphrase })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await c.server.simulateTransaction(tx);
  const err = simError(sim);
  if (err) throw new SimFailed(`read ${method}: ${err}`, err, (sim as rpc.Api.SimulateTransactionErrorResponse).events ?? []);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`read ${method}: no result`);
  return scValToNative(sim.result.retval) as T;
}

/** Classic transaction with one or more operations. */
export async function classic(c: Chain, source: Keypair, ops: xdr.Operation[], label: string, extraSigners: Keypair[] = []): Promise<Sent> {
  const account = await c.server.getAccount(source.publicKey());
  const b = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: c.passphrase }).setTimeout(300);
  for (const op of ops) b.addOperation(op);
  const tx = b.build();
  tx.sign(source, ...extraSigners);
  return sendAndPoll(c, tx, label);
}

export async function accountExists(c: Chain, g: string): Promise<boolean> {
  try {
    await c.server.getAccount(g);
    return true;
  } catch {
    return false;
  }
}

/** Deploys `wasmHashHex` from `deployer` with `salt` unless that contract already exists. */
export async function deployContract(
  c: Chain,
  deployer: Keypair,
  wasmHashHex: string,
  salt: Uint8Array,
  args: xdr.ScVal[],
  label: string,
): Promise<{ id: string; hash?: string }> {
  const id = contractIdFor(c, deployer.publicKey(), salt);
  if (await contractExists(c, id)) return { id };
  const op = Operation.createCustomContract({
    address: new Address(deployer.publicKey()),
    wasmHash: Buffer.from(wasmHashHex, "hex"),
    salt: Buffer.from(salt),
    constructorArgs: args,
  });
  const r = await invokeOp(c, deployer, op, label);
  return { id, hash: r.hash };
}
