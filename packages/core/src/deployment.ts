// The shape of deployments/testnet.json (public data only: contract IDs,
// public keys, wasm hashes and tx hashes; secrets live in .keys/, never here).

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
  /** A second guard and rescue delegate for Blend's own TestnetV2 pool (npm run drill:blend-pool). */
  blendTestnetPool?: BlendTestnetPool;
  /** OpenZeppelin smart-account support (npm run deploy:oz-policy, npm run drill:oz). */
  oz?: OzDeployment;
  /** Salt tag of the current guard and rescue delegate pair after `setup:testnet --contracts-only` (guard and delegate wasm prefixes). */
  pairTag?: string;
};

/**
 * Blend's TestnetV2 pool and the Parachute guard and rescue delegate deployed for
 * it. The guard and the delegate take one pool at construction, so each pool
 * gets its own pair, built from the same wasm.
 */
export type BlendTestnetPool = {
  /** where the pool, oracle and asset ids come from */
  source: string;
  pool: string;
  oracle: string;
  /** collateral and debt assets the drill uses: SAC ids */
  assets: { XLM: string; USDC: string };
  usdcIssuer: string;
  guard: string;
  rescue_delegate: string;
  /** the migrator bound to this pool's guard (npm run deploy:migrator) */
  migrator?: string;
  /** the OpenZeppelin policy bound to this pool's rescue delegate (npm run deploy:oz-policy) */
  oz_policy?: string;
  deployedWasm: { guard: string; rescue_delegate: string; migrator?: string; oz_policy?: string };
  txs: Record<string, string>;
  /** the latest drill:blend-pool run */
  drill?: { at: string; account: string; rescue: string; hfBefore: string; hfAfter: string; repaid: string; fee: string; feeBps: string };
};

/**
 * OpenZeppelin smart-account support. The policies themselves are `contracts.oz_policy` (demo pool)
 * and `blendTestnetPool.oz_policy`; their wasm and the OZ account wasm are `wasm.oz_policy` and
 * `wasm.oz_account`.
 */
export type OzDeployment = {
  /** OpenZeppelin Contracts for Stellar release the policy and the account are built from */
  release: string;
  /** who deployed the policies (any key can: the policy has no admin) */
  deployer: string;
  txs: Record<string, string>;
  /** the latest `npm run drill:oz` per pool ("demo", "blend") */
  drill?: Record<string, OzDrill>;
};
export type OzDrill = {
  at: string;
  account: string;
  owner: string;
  rules: { pool: number; debt: number };
  rescue?: string;
  keeper?: string;
  hfBefore?: string;
  hfAfter?: string;
  repaid?: string;
  fee?: string;
  /** days the rules and their policy entry live after the owner paid their rent (drill:oz step 2) */
  ruleDays?: number;
  /** step 6: a keeper's TTL pass took the account into upkeep, with this many watched entries */
  upkeep?: { admitted: boolean; watched: number; ruleDays: number };
  /**
   * drill:oz --passkey: the account's one signer is a passkey (External(WebAuthn verifier, public
   * key ++ credential id)), made and signed for through the Smart Account Kit; `owner` is then the
   * fee key, which pays every transaction and is no signer on the account.
   */
  passkey?: { kit: string; verifier: string; credentialId: string; publicKey: string; signatures: number };
  txs: Record<string, string>;
};

// ---------- static infra vs per-run state ----------
//
// deployments/testnet.json (committed) holds the static infra only;
// deployments/.demo-state.json (gitignored) holds everything a run creates.

/** Contracts that are infra: everything else (user and demo accounts) is local state. */
export const STATIC_CONTRACTS = ["mock_comet", "demo_oracle", "backstop", "pool_factory", "pool", "rescue_delegate", "guard", "migrator", "oz_policy"] as const;
/** Infra roles whose public keys are committed: the pool admin, the PUSD issuer and the lender. */
export const STATIC_ACCOUNTS = ["admin", "issuer", "lender"] as const;

export type StaticDeployment = Pick<Deployment, "network" | "runId" | "createdAt" | "accounts" | "assets" | "wasm" | "deployedWasm" | "contracts" | "blendTestnetPool" | "oz" | "pairTag">;
export type LocalState = Partial<Pick<Deployment, "accounts" | "contracts" | "deployedWasm" | "users" | "demo" | "txs" | "done" | "updatedAt">>;

const pick = (o: Record<string, string>, keys: readonly string[], keep: boolean): Record<string, string> =>
  Object.fromEntries(Object.entries(o).filter(([k]) => keys.includes(k) === keep));

export function splitDeployment(d: Deployment): { static: StaticDeployment; local: LocalState } {
  return {
    static: {
      network: d.network,
      runId: d.runId,
      createdAt: d.createdAt,
      accounts: pick(d.accounts, STATIC_ACCOUNTS, true),
      assets: d.assets,
      wasm: d.wasm,
      deployedWasm: pick(d.deployedWasm, STATIC_CONTRACTS, true),
      contracts: pick(d.contracts, STATIC_CONTRACTS, true),
      ...(d.blendTestnetPool ? { blendTestnetPool: d.blendTestnetPool } : {}),
      ...(d.oz ? { oz: d.oz } : {}),
      ...(d.pairTag ? { pairTag: d.pairTag } : {}),
    },
    local: {
      accounts: pick(d.accounts, STATIC_ACCOUNTS, false),
      contracts: pick(d.contracts, STATIC_CONTRACTS, false),
      deployedWasm: pick(d.deployedWasm, STATIC_CONTRACTS, false),
      users: d.users,
      demo: d.demo,
      txs: d.txs,
      done: d.done,
      updatedAt: d.updatedAt,
    },
  };
}

/** The static file plus (optionally) the local state; the web passes the static file alone. */
export function mergeDeployment(s: StaticDeployment, local: LocalState = {}): Deployment {
  return {
    ...s,
    accounts: { ...s.accounts, ...local.accounts },
    contracts: { ...s.contracts, ...local.contracts },
    deployedWasm: { ...s.deployedWasm, ...local.deployedWasm },
    users: local.users ?? {},
    demo: local.demo,
    txs: local.txs ?? {},
    done: local.done ?? {},
    updatedAt: local.updatedAt,
  };
}
