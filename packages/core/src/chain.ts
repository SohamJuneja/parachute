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
//   accounts and writes that ScVal verbatim, and hands the callback the
//   payload it built for the entry's credential type (base/auth.js:32-140)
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
  type Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

export type Chain = {
  /** Every call goes through retryingServer: transient failures are retried, all errors are Error instances. */
  server: rpc.Server;
  passphrase: string;
  /** e.g. https://stellar.expert/explorer/testnet */
  explorer: string;
  /** progress lines (the CLI prefixes a time) */
  log: (msg: string) => void;
  /** result lines printed as they are */
  print: (msg: string) => void;
  /** one line per retried transient RPC failure (defaults to log) */
  warn: (msg: string) => void;
};

export function makeChain(o: {
  rpcUrl: string;
  passphrase: string;
  explorer: string;
  log?: (m: string) => void;
  print?: (m: string) => void;
  warn?: (m: string) => void;
}): Chain {
  const log = o.log ?? ((m: string) => console.log(m));
  const c = {
    passphrase: o.passphrase,
    explorer: o.explorer,
    log,
    print: o.print ?? ((m: string) => console.log(m)),
    warn: o.warn ?? log,
  } as Chain;
  c.server = retryingServer(new rpc.Server(o.rpcUrl), c);
  return c;
}

// ---------- RPC failures and retries ----------

/**
 * An RPC call that failed below the contract layer. The SDK throws JSON-RPC
 * errors as the bare `{ code, message, data }` object from the response
 * (@stellar/stellar-sdk 17.4.0 lib/esm/rpc/jsonrpc.js:12-13) and HTTP errors
 * as an Error with `response.status` (lib/esm/http-client/fetch-client.js:207-218).
 * Both become this class, so nothing prints as "[object Object]".
 */
export class RpcFailure extends Error {
  readonly method: string;
  /** JSON-RPC error code, e.g. -32600 */
  readonly code: number | undefined;
  /** HTTP status, when the server answered with one */
  readonly status: number | undefined;
  readonly transient: boolean;
  constructor(method: string, message: string, o: { code?: number; status?: number; transient: boolean; cause?: unknown }) {
    super(`RPC ${method}: ${message}`, { cause: o.cause });
    this.method = method;
    this.code = o.code;
    this.status = o.status;
    this.transient = o.transient;
  }
}

/** HTTP statuses retried: request timeout, rate limit, unavailable, gateway timeout. */
const TRANSIENT_HTTP = new Set([408, 429, 503, 504]);
/** Timeouts and dropped connections, from the SDK's fetch client and the platform fetch. */
const TRANSIENT_TEXT = /timeout of \d+ms exceeded|timed? ?out|fetch failed|Failed to fetch|NetworkError|network error|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i;
/** JSON-RPC errors where the server itself asks for a retry, e.g. testnet RPC's "-32004: preflight queue full; retry later" under load. */
const TRANSIENT_JSONRPC = /queue full|retry later|try again later|rate limit|too many requests/i;

function toRpcFailure(method: string, e: unknown): RpcFailure | unknown {
  if (e instanceof RpcFailure) return e;
  if (e && typeof e === "object" && !(e instanceof Error) && "message" in e) {
    const o = e as { code?: unknown; message?: unknown; data?: unknown };
    const data = o.data === undefined ? "" : ` (${safeJson(o.data)})`;
    return new RpcFailure(method, `JSON-RPC error ${String(o.code ?? "?")}: ${String(o.message)}${data}`, {
      code: typeof o.code === "number" ? o.code : undefined,
      transient: TRANSIENT_JSONRPC.test(String(o.message)),
      cause: e,
    });
  }
  if (e instanceof Error) {
    const res = (e as Error & { response?: { status?: number; statusText?: string; data?: unknown } }).response;
    if (res?.status !== undefined) {
      const body = res.data === undefined ? "" : `: ${safeJson(res.data).slice(0, 300)}`;
      return new RpcFailure(method, `HTTP ${res.status} ${res.statusText ?? ""}`.trim() + body, { status: res.status, transient: TRANSIENT_HTTP.has(res.status), cause: e });
    }
    if (TRANSIENT_TEXT.test(e.message) || TRANSIENT_TEXT.test(String((e as { cause?: unknown }).cause ?? ""))) {
      return new RpcFailure(method, e.message, { transient: true, cause: e });
    }
  }
  return e;
}

export function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)) ?? String(v);
  } catch {
    return String(v);
  }
}

/** True only for failures worth repeating: timeouts, rate limits, TRY_AGAIN_LATER, tx not found while polling. */
export function isTransient(e: unknown): boolean {
  return (e instanceof RpcFailure && e.transient) || e instanceof TryAgainLater || e instanceof TxNotFound;
}

/** sendTransaction answered TRY_AGAIN_LATER. */
export class TryAgainLater extends Error {}
/** pollTransaction gave up with NOT_FOUND. */
export class TxNotFound extends Error {}

export const RETRY_TRIES = 3;
export const RETRY_DELAYS_MS = [1_500, 3_000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs `fn` up to RETRY_TRIES times, waiting RETRY_DELAYS_MS between tries,
 * but only while it fails transiently (isTransient). Contract errors, failed
 * simulations and failed transactions are thrown at once.
 */
export async function retry<T>(c: Pick<Chain, "warn">, what: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const err = toRpcFailure(what, e);
      if (!isTransient(err) || attempt >= RETRY_TRIES) throw err;
      const wait = RETRY_DELAYS_MS[attempt - 1] ?? RETRY_DELAYS_MS.at(-1)!;
      c.warn(`${err instanceof Error ? err.message : String(err)}; try ${attempt + 1} of ${RETRY_TRIES} in ${wait / 1000} s`);
      await sleep(wait);
    }
  }
}

/** Not repeated automatically: a repeat could act twice. sendAndPoll handles sending itself. */
const NO_AUTO_RETRY = new Set(["sendTransaction", "fundAddress", "requestAirdrop"]);

/** Wraps every rpc.Server method: errors normalised to Error, read-only calls retried when transient. */
function retryingServer(server: rpc.Server, c: Pick<Chain, "warn">): rpc.Server {
  return new Proxy(server, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function" || typeof prop !== "string") return v;
      return (...args: unknown[]) => {
        const call = () => (v as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        if (NO_AUTO_RETRY.has(prop)) return call().catch((e) => Promise.reject(toRpcFailure(prop, e)));
        return retry(c, prop, call);
      };
    },
  });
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

/**
 * Signs the given auth entry for a custom account (signature shape is the
 * account's own). It may return more than one entry: an OpenZeppelin smart
 * account's entry plus its owner's entry for `__check_auth` (oz-protect.ts).
 */
export type CustomSigner = (entry: xdr.SorobanAuthorizationEntry, validUntil: number) => Promise<xdr.SorobanAuthorizationEntry | xdr.SorobanAuthorizationEntry[]>;

/**
 * The owner's authorization of `<account>.__check_auth(payload)`: the
 * invocation contracts/account requires through
 * `owner.require_auth_for_args((payload,))`. The host runs `__check_auth` as
 * an ordinary call frame named `__check_auth` (soroban-env-host 30.0.1
 * src/builtin_contracts/account_contract.rs:150-170), so this is the root the
 * owner's entry must carry. Recording simulation never runs `__check_auth`
 * (src/auth.rs:1369-1371), so callers build this entry themselves.
 */
export function checkAuthInvocation(account: string, payload: Uint8Array): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(account).toScAddress(),
        functionName: "__check_auth",
        args: [xdr.ScVal.scvBytes(Buffer.from(payload))],
      }),
    ),
    subInvocations: [],
  });
}

/**
 * Owner path of contracts/account for one recorded account entry:
 * 1. the account's entry with its expiration set and a Void signature
 *    (`type Signature = ()`), and its payload: sha256 of the entry's
 *    preimage, which the SDK builds for the entry's credential type
 *    (address-bound for `sorobanCredentialsAddressV2`, CAP-71);
 * 2. the owner's entry for `<account>.__check_auth(payload)`.
 *
 * When the owner is the transaction's source, its entry uses source-account
 * credentials and the transaction signature authorizes it (src/auth.rs:110-117),
 * so a wallet signs once, with signTransaction. Otherwise the entry gets
 * address credentials with a fresh nonce for `signOwner` to sign (a Keypair
 * through authorizeEntry, or a wallet's signAuthEntry: the preimage is bound
 * to the owner's own G address, which wallets accept).
 */
export async function ownerAuthEntries(
  c: Pick<Chain, "passphrase">,
  entry: xdr.SorobanAuthorizationEntry,
  owner: string,
  source: string,
  validUntil: number,
  signOwner?: (e: xdr.SorobanAuthorizationEntry) => Promise<xdr.SorobanAuthorizationEntry>,
): Promise<{ account: xdr.SorobanAuthorizationEntry; owner: xdr.SorobanAuthorizationEntry; payload: Uint8Array }> {
  let payload: Uint8Array | undefined;
  const account = await authorizeEntry(
    entry,
    async (_preimage, p) => {
      payload = p;
      return { signatureScVal: xdr.ScVal.scvVoid() };
    },
    validUntil,
    c.passphrase,
  );
  if (!payload) throw new Error("ownerAuthEntries: the SDK built no payload");
  const accountAddr = Address.fromScAddress(authAddress(entry)).toString();
  const root = checkAuthInvocation(accountAddr, payload);
  if (owner === source) {
    const ownerEntry = new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: root });
    return { account, owner: ownerEntry, payload };
  }
  if (!signOwner) throw new Error(`ownerAuthEntries: owner ${owner} is not the tx source and no signer was given`);
  // nonce is an int64 bigint in SDK 17.4 (xdr/generated/soroban-address-credentials.d.ts:7)
  const nonce = new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer).getBigInt64(0);
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({ address: new Address(owner).toScAddress(), nonce, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: root,
  });
  return { account, owner: await signOwner(unsigned), payload };
}

/** The address an address-credentials entry is for. */
export function authAddress(e: xdr.SorobanAuthorizationEntry): xdr.ScAddress {
  const cr = e.credentials as unknown as { type: string; value: unknown };
  switch (cr.type) {
    case "sorobanCredentialsAddress":
    case "sorobanCredentialsAddressV2":
      return (cr.value as xdr.SorobanAddressCredentials).address;
    case "sorobanCredentialsAddressWithDelegates":
      return (cr.value as xdr.SorobanAddressCredentialsWithDelegates).addressCredentials.address;
    default:
      throw new Error(`no address in ${cr.type} credentials`);
  }
}

export type Sent = { hash: string; ledger: number; ret: xdr.ScVal | undefined; feeCharged: string };

export type InvokeOpts = {
  /** custom-account signers by contract address */
  custom?: Record<string, CustomSigner>;
  /** extra G-account signers for address credentials (not the tx source) */
  keys?: Keypair[];
  /**
   * Parachute accounts (contracts/account) by contract address, each with its
   * owner's address: the owner path is added with ownerAuthEntries. An owner
   * that is not the tx source must be in `keys`, or have an `ownerSigners` entry.
   */
  owners?: Record<string, string>;
  /** signs an owner's address-credentials entry (e.g. a wallet's signAuthEntry) */
  ownerSigners?: Record<string, (e: xdr.SorobanAuthorizationEntry, validUntil: number) => Promise<xdr.SorobanAuthorizationEntry>>;
  /**
   * Pays for a RestoreFootprint when the simulation says an entry the call
   * needs is archived (rpc.Api.isSimulationRestore). invokeOp passes the
   * source; without it prepareOp throws NeedsRestore.
   */
  restorer?: Keypair;
  /**
   * Extra CPU instructions over the simulated count, in percent (default 0).
   * On a busy pool a submit can do more work in the ledger it lands in than in
   * simulation (emission and interest updates), and the host then refuses it
   * with "operation instructions exceeds amount specified" (Blend TestnetV2,
   * 2026-12-26). The resource fee margin covers the extra instructions.
   */
  cpuMarginPct?: number;
  /** contract data keys to declare read-write even where simulation only read them (withReadWrite) */
  readWrite?: ReadWriteRule[];
  /**
   * Stop after the recording simulation: the transaction assembled with the
   * recorded, unsigned entries and nothing signed. /protect reads it back
   * before a passkey signs, because a passkey prompts as it signs (oz-passkey.ts);
   * the transaction it then sends is prepared again with the signer and must
   * call the same host function (sameHostFunction).
   */
  recordOnly?: boolean;
};

/** True when two transactions invoke the same host function with the same arguments (their auth may differ). */
export function sameHostFunction(a: Transaction, b: Transaction): boolean {
  const f = (t: Transaction) => {
    const op = t.operations[0] as unknown as { type: string; func?: xdr.HostFunction };
    return t.operations.length === 1 && op.type === "invokeHostFunction" && op.func ? op.func.toXDR("base64") : null;
  };
  const x = f(a);
  return x !== null && x === f(b);
}

/** Contract data keys of `contract` whose key is a vec starting with one of `symbols` (a #[contracttype] enum variant). */
export type ReadWriteRule = { contract: string; symbols: string[] };
/**
 * What one key moved to read-write adds: testnet CONFIG_SETTING (2026-12-27)
 * fee_write_ledger_entry 1,250 and fee_write1_kb 437 stroops, so about 1,470
 * for a 512-byte entry; rounded up. Write fees are charged on the declared
 * footprint, written or not.
 */
export const RW_FEE_PER_KEY = 4_000n;
/** A Blend pool's emission entries (pool/src/storage.rs PoolDataKey::EmisData(u32), UserEmis(UserReserveKey)), which any submit may write. */
export const blendEmissionKeys = (pool: string): ReadWriteRule[] => [{ contract: pool, symbols: ["EmisData", "UserEmis"] }];
export const RW_BYTES_PER_KEY = 512;

/**
 * Moves read-only footprint keys that match `rules` to read-write, and adds
 * their write bytes and fee. Why: simulation runs against the last closed
 * ledger. If another transaction in that ledger already updated a Blend
 * reserve's emission index (EmisData) or a user's emission entry (UserEmis),
 * simulation sees no time to accrue and only reads the entry; in the next
 * ledger the same call writes it, and the host refuses "trying to access
 * contract data key outside of the footprint" (Blend TestnetV2, tx 5c76dd85,
 * EmisData(6), 2026-12-26). Declaring it read-write costs a few thousand
 * stroops and removes the race. Returns how many keys moved.
 */
export function withReadWrite(sim: rpc.Api.SimulateTransactionSuccessResponse, rules: ReadWriteRule[]): number {
  if (!rules.length) return 0;
  const data = sim.transactionData;
  const ro = data.getReadOnly();
  const rw = data.getReadWrite();
  const keep: typeof ro = [];
  const moved: typeof ro = [];
  for (const k of ro) (readWriteMatch(k, rules) ? moved : keep).push(k);
  if (!moved.length) return 0;
  data.setFootprint(keep, [...rw, ...moved]);
  const r = data.build().resources;
  data.setResources(r.instructions, r.diskReadBytes, r.writeBytes + RW_BYTES_PER_KEY * moved.length);
  const fee = BigInt(sim.minResourceFee) + RW_FEE_PER_KEY * BigInt(moved.length);
  data.setResourceFee(fee.toString());
  sim.minResourceFee = fee.toString();
  return moved.length;
}

function readWriteMatch(k: xdr.LedgerKey, rules: ReadWriteRule[]): boolean {
  if (k.type !== "contractData") return false;
  const contract = Address.fromScAddress(k.contractData.contract).toString();
  const rule = rules.find((r) => r.contract === contract);
  if (!rule) return false;
  const v = k.contractData.key;
  if (v.type !== "scvVec" || !v.vec?.length) return false;
  const head = v.vec[0]!;
  return head.type === "scvSymbol" && rule.symbols.includes(head.sym.toString());
}

/** The simulation found archived entries and nobody was given to pay for their restore. */
export class NeedsRestore extends Error {}

/**
 * Sends the RestoreFootprint a simulation's restorePreamble asks for: its
 * soroban data (a read-write footprint of the archived entries) and its
 * minResourceFee on top of the inclusion fee. This is the SDK's documented
 * restore flow (https://developers.stellar.org/docs/build/guides/archival/restore-data-js).
 * @stellar/stellar-sdk 17.4.0 returns such a response from simulateTransaction
 * with isSimulationSuccess also true, so callers check
 * rpc.Api.isSimulationRestore first (lib/axios/cjs/rpc/api.js:38-45).
 */
export async function restoreFromPreamble(
  c: Chain,
  kp: Keypair,
  preamble: { minResourceFee: string; transactionData: { build(): xdr.SorobanTransactionData } },
  label: string,
): Promise<Sent> {
  const account = await c.server.getAccount(kp.publicKey());
  const data = preamble.transactionData.build();
  const fee = BigInt(BASE_FEE) + BigInt(preamble.minResourceFee);
  const tx = new TransactionBuilder(account, { fee: fee.toString(), networkPassphrase: c.passphrase })
    .setSorobanData(data)
    .addOperation(Operation.restoreFootprint({}))
    .setTimeout(300)
    .build();
  tx.sign(kp);
  const n = (data as unknown as { resources: { footprint: { readWrite: unknown[] } } }).resources.footprint.readWrite.length;
  c.log(`${label}: restoring ${n} archived entr${n === 1 ? "y" : "ies"}`);
  const sent = await sendAndPoll(c, tx, label);
  c.log(`${label}: restored, tx ${sent.hash}`);
  return sent;
}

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
  /** true when the transaction was included and failed (its fee was charged), false when the network refused it at send */
  readonly onChain: boolean;
  constructor(message: string, txHash: string | undefined, events: xdr.DiagnosticEvent[], onChain = false) {
    super(message);
    this.hash = txHash;
    this.events = events;
    this.onChain = onChain;
  }
}

/**
 * Simulates, authorizes every address entry (custom signers, keys, owner
 * paths), re-simulates in enforce mode and assembles. The result is unsigned:
 * the source signs it (invokeOp, or a wallet's signTransaction) and
 * sendAndPoll submits it.
 */
export async function prepareOp(c: Chain, source: string, op: xdr.Operation, label: string, opts: InvokeOpts = {}): Promise<Transaction> {
  const seq = (await c.server.getAccount(source)).sequenceNumber();
  // build() increments the Account's sequence, so each build gets a fresh copy.
  const build = (o: xdr.Operation) =>
    new TransactionBuilder(new Account(source, seq), { fee: BASE_FEE, networkPassphrase: c.passphrase })
      .addOperation(o)
      .setTimeout(300)
      .build();

  const tx = build(op);
  const sim = await c.server.simulateTransaction(tx);
  const err = simError(sim);
  if (err) throw new SimFailed(`${label}: simulation failed\n${err}`, err, (sim as rpc.Api.SimulateTransactionErrorResponse).events ?? []);
  // A restore response also passes isSimulationSuccess (SDK 17.4.0): check it first.
  if (rpc.Api.isSimulationRestore(sim)) {
    if (!opts.restorer) throw new NeedsRestore(`${label}: simulation needs a restore of archived entries`);
    await restoreFromPreamble(c, opts.restorer, sim.restorePreamble, label);
    return prepareOp(c, source, op, label, { ...opts, restorer: undefined });
  }
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`${label}: unexpected simulation response`);

  let finalTx = tx;
  let finalSim = sim;
  const entries = sim.result?.auth ?? [];
  const needsSigning = entries.some((e) => e.credentials.type !== "sorobanCredentialsSourceAccount");
  if (needsSigning && !opts.recordOnly) {
    const validUntil = sim.latestLedger + 120;
    const signed: xdr.SorobanAuthorizationEntry[] = [];
    for (const e of entries) {
      if (e.credentials.type === "sorobanCredentialsSourceAccount") {
        signed.push(e);
        continue;
      }
      const credAddr = Address.fromScAddress(authAddress(e)).toString();
      const owner = opts.owners?.[credAddr];
      const custom = opts.custom?.[credAddr];
      const kp = opts.keys?.find((k) => k.publicKey() === credAddr);
      if (owner) {
        const ownerKp = opts.keys?.find((k) => k.publicKey() === owner);
        const viaWallet = opts.ownerSigners?.[owner];
        const signOwner = ownerKp
          ? (u: xdr.SorobanAuthorizationEntry) => authorizeEntry(u, ownerKp, validUntil, c.passphrase)
          : viaWallet
            ? (u: xdr.SorobanAuthorizationEntry) => viaWallet(u, validUntil)
            : undefined;
        const pair = await ownerAuthEntries(c, e, owner, source, validUntil, signOwner);
        signed.push(pair.account, pair.owner);
      } else if (custom) signed.push(...[await custom(e, validUntil)].flat());
      else if (kp) signed.push(await authorizeEntry(e, kp, validUntil, c.passphrase));
      else throw new Error(`${label}: no signer for auth address ${credAddr}`);
    }
    const ihf = tx.operations[0] as unknown as { func: xdr.HostFunction };
    finalTx = build(Operation.invokeHostFunction({ func: ihf.func, auth: signed }));
    const sim2 = await c.server.simulateTransaction(finalTx, undefined, "enforce");
    const err2 = simError(sim2);
    if (err2) throw new SimFailed(`${label}: enforce-mode simulation failed\n${err2}`, err2, (sim2 as rpc.Api.SimulateTransactionErrorResponse).events ?? []);
    if (rpc.Api.isSimulationRestore(sim2)) throw new NeedsRestore(`${label}: enforce-mode simulation needs a restore of archived entries`);
    if (!rpc.Api.isSimulationSuccess(sim2)) throw new Error(`${label}: unexpected enforce-mode simulation response`);
    finalSim = sim2;
  }
  if (opts.cpuMarginPct) withCpuMargin(finalSim, opts.cpuMarginPct);
  if (opts.readWrite) withReadWrite(finalSim, opts.readWrite);
  return rpc.assembleTransaction(finalTx, withFeeMargin(finalSim)).build();
}

/** Extra resource fee on top of the simulated one, in percent. */
export const RESOURCE_FEE_MARGIN_PCT = 20n;

/**
 * Raises the simulated resource fee by RESOURCE_FEE_MARGIN_PCT before the
 * transaction is assembled. The network refunds the unused refundable part, so
 * this costs nothing when the simulation was exact. Without it a transaction
 * whose rent grows between simulation and inclusion (a TTL extension on a shared
 * entry, for example) fails with invokeHostFunctionInsufficientRefundableFee, as
 * one keeper rescue did on testnet (tx 7c0640c0, 2026-12-24). The builder adds
 * the soroban data's resource fee to the transaction fee
 * (@stellar/stellar-sdk lib/esm/base/transaction_builder.js:799).
 */
export function withFeeMargin<T extends rpc.Api.SimulateTransactionSuccessResponse>(sim: T): T {
  const fee = BigInt(sim.minResourceFee);
  const bumped = fee + (fee * RESOURCE_FEE_MARGIN_PCT + 99n) / 100n;
  sim.transactionData.setResourceFee(bumped.toString());
  return { ...sim, minResourceFee: bumped.toString() };
}

/**
 * fee_rate_per_instructions_increment, stroops per 10,000 instructions: 3 on
 * testnet and on mainnet (CONFIG_SETTING_CONTRACT_COMPUTE_V0 read with
 * getLedgerEntries from soroban-testnet.stellar.org and
 * soroban-rpc.mainnet.stellar.gateway.fm, 2026-12-27).
 */
export const FEE_PER_10K_INSTRUCTIONS = 3n;

/**
 * Raises the simulated instruction count by `pct` percent, capped at the
 * network's 400M per transaction, and adds what the extra instructions cost to
 * the resource fee (instructions are charged as declared). Returns the added
 * instructions.
 */
export function withCpuMargin(sim: rpc.Api.SimulateTransactionSuccessResponse, pct: number): number {
  // SDK 17 XDR values are plain readonly properties (xdr/generated/soroban-resources.d.ts)
  const r = sim.transactionData.build().resources;
  const cpu = Math.min(Math.ceil(r.instructions * (1 + pct / 100)), 400_000_000);
  const added = cpu - r.instructions;
  sim.transactionData.setResources(cpu, r.diskReadBytes, r.writeBytes);
  const fee = BigInt(sim.minResourceFee) + ((BigInt(added) + 9_999n) / 10_000n) * FEE_PER_10K_INSTRUCTIONS;
  sim.transactionData.setResourceFee(fee.toString());
  sim.minResourceFee = fee.toString();
  return added;
}

/** prepareOp, signed by the source, submitted and polled. */
export async function invokeOp(c: Chain, source: Keypair, op: xdr.Operation, label: string, opts: InvokeOpts = {}): Promise<Sent> {
  const ready = await prepareOp(c, source.publicKey(), op, label, { restorer: source, ...opts });
  ready.sign(source);
  return sendAndPoll(c, ready, label);
}

/** An unsigned classic transaction (e.g. a trustline) for a wallet to sign. */
export async function prepareClassic(c: Chain, source: string, ops: xdr.Operation[]): Promise<Transaction> {
  const account = await c.server.getAccount(source);
  const b = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: c.passphrase }).setTimeout(300);
  for (const op of ops) b.addOperation(op);
  return b.build();
}

/**
 * An XDR union as @stellar/stellar-sdk 17.4.0 models it: a `type` name and a
 * `value` getter for the arm (lib/cjs/xdr/generated/transaction-result-result.js,
 * operation-result.js, operation-result-tr.js).
 */
type Union = { type: string; value?: unknown };

/** e.g. "txBadSeq", or "txFailed (invokeHostFunction: invokeHostFunctionTrapped)" from a TransactionResult. */
export function resultCode(r: xdr.TransactionResult | undefined): string {
  if (!r) return "no result";
  const res = (r as unknown as { result: Union }).result;
  const arm = res.value;
  if (!Array.isArray(arm)) return res.type;
  const inner = (arm as Union[]).map((op) => {
    if (op.type !== "opInner") return op.type;
    const tr = op.value as Union;
    const code = tr.value as Union | undefined;
    return code && typeof code === "object" && "type" in code ? `${tr.type}: ${code.type}` : tr.type;
  });
  return inner.length ? `${res.type} (${inner.join(", ")})` : res.type;
}

/** Seconds each pollTransaction try waits for a tx before reporting NOT_FOUND. */
const POLL_ATTEMPTS = 40;

/**
 * Sends a signed transaction and waits for it. Resending the same signed
 * envelope is safe (same hash), so a send that timed out or answered
 * TRY_AGAIN_LATER is sent again, and a tx still NOT_FOUND after polling is
 * polled again, each up to RETRY_TRIES times. ERROR and FAILED are thrown at once.
 */
export async function sendAndPoll(c: Chain, tx: ReturnType<TransactionBuilder["build"]>, label: string): Promise<Sent> {
  const txHash = Buffer.from(tx.hash()).toString("hex");
  let resent = false;
  const sent = await retry(c, `${label}: sendTransaction`, async () => {
    try {
      const s = await c.server.sendTransaction(tx);
      if (s.status === "TRY_AGAIN_LATER") throw new TryAgainLater(`${label}: send TRY_AGAIN_LATER`);
      return s;
    } catch (e) {
      resent = true;
      throw e;
    }
  });
  if (sent.status === "ERROR") {
    const code = resultCode(sent.errorResult);
    // After a resend, a bad sequence can mean the first copy already landed: look for it before failing.
    if (!(resent && code.startsWith("txBadSeq"))) {
      throw new TxFailed(`${label}: send ERROR: ${code}`, sent.hash, sent.diagnosticEvents ?? []);
    }
  }
  // PENDING and DUPLICATE both mean the network has it: poll.
  const res = await retry(c, `${label}: pollTransaction`, async () => {
    const r = await c.server.pollTransaction(txHash, { attempts: POLL_ATTEMPTS, sleepStrategy: () => 1000 });
    if (r.status === "NOT_FOUND") throw new TxNotFound(`${label}: tx ${txHash} not found after ${POLL_ATTEMPTS} s of polling`);
    return r;
  });
  if (res.status !== "SUCCESS") {
    const events = "diagnosticEventsXdr" in res && res.diagnosticEventsXdr ? res.diagnosticEventsXdr : [];
    const code = "resultXdr" in res && res.resultXdr ? resultCode(res.resultXdr) : "";
    throw new TxFailed(`${label}: tx ${txHash} ${res.status}${code ? `: ${code}` : ""}`, txHash, events, true);
  }
  return {
    hash: txHash,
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
  // A restore response also passes isSimulationSuccess (SDK 17.4.0): check it first.
  if (rpc.Api.isSimulationRestore(sim)) throw new NeedsRestore(`read ${method}: needs a restore of archived entries`);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`read ${method}: no result`);
  return scValToNative(sim.result.retval) as T;
}

/**
 * Read-only call through simulation with a placeholder source: simulation
 * neither loads nor checks the source account (research/blend_liquidations.ts
 * relies on the same), so this saves read()'s getAccount round trip.
 */
export async function view<T = unknown>(c: Chain, contract: string, method: string, args: xdr.ScVal[] = []): Promise<T> {
  const tx = new TransactionBuilder(new Account(VIEW_SOURCE, "0"), { fee: BASE_FEE, networkPassphrase: c.passphrase })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await c.server.simulateTransaction(tx);
  const err = simError(sim);
  if (err) throw new SimFailed(`view ${method}: ${err}`, err, (sim as rpc.Api.SimulateTransactionErrorResponse).events ?? []);
  // A restore response also passes isSimulationSuccess (SDK 17.4.0): check it first.
  if (rpc.Api.isSimulationRestore(sim)) throw new NeedsRestore(`view ${method}: needs a restore of archived entries`);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`view ${method}: no result`);
  return scValToNative(sim.result.retval) as T;
}
/** Any valid G address works as view()'s source; this one has no key anyone uses. */
const VIEW_SOURCE = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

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
