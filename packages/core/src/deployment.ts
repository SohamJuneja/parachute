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
};

// ---------- static infra vs per-run state ----------
//
// deployments/testnet.json (committed) holds the static infra only;
// deployments/.demo-state.json (gitignored) holds everything a run creates.

/** Contracts that are infra: everything else (user and demo accounts) is local state. */
export const STATIC_CONTRACTS = ["mock_comet", "demo_oracle", "backstop", "pool_factory", "pool", "rescue_delegate", "guard"] as const;
/** Infra roles whose public keys are committed: the pool admin, the PUSD issuer and the lender. */
export const STATIC_ACCOUNTS = ["admin", "issuer", "lender"] as const;

export type StaticDeployment = Pick<Deployment, "network" | "runId" | "createdAt" | "accounts" | "assets" | "wasm" | "deployedWasm" | "contracts">;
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
