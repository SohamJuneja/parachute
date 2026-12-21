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
