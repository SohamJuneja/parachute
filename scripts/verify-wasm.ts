// Reproducible wasm check for Parachute's own contracts.
//
// 1. Builds every contract with `stellar contract build`, the same command
//    scripts/setup-testnet.ts deploys from.
// 2. Compares the sha256 of each build with wasm/SHA256SUMS.
// 3. Unless --build-only: fetches the wasm behind each deployed contract with
//    `stellar contract fetch` and compares its sha256 with the local build
//    (our contracts) or with vendor/blend (the Blend v2.0.0 release wasms).
// 4. Unless --build-only: checks that each guard's configured oracle (read from
//    its instance storage) is its pool's oracle from pool.get_config()
//    (packages/core/src/guard-config.ts).
//
// Flags:
//   --build-only  steps 1 and 2 only (what CI runs: no network)
//   --write       rewrite wasm/SHA256SUMS from this build, then stop
//
// Exit code 1 on any mismatch or failed fetch. Prints a table either way.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SUMS = join(ROOT, "wasm", "SHA256SUMS");
const OUT = "target/wasm32v1-none/release";

// The toolchain SHA256SUMS was produced with (see wasm/README.md).
const PINNED = { rustc: "1.100.1", stellar: "30.0.1" };

/** Our contracts: crate name -> built file. */
const OURS = ["account", "demo_oracle", "guard", "migrator", "mock_comet", "rescue_delegate"] as const;
/** Blend release wasms deployed unmodified (vendor/blend/SOURCES.md). */
const VENDORED: Record<string, string> = {
  backstop: "vendor/blend/v2.0.0/backstop_v2.0.0.wasm",
  pool_factory: "vendor/blend/v2.0.0/pool-factory_v2.0.0.wasm",
  pool: "vendor/blend/v2.0.0/pool_v2.0.0.wasm",
};

const args = new Set(process.argv.slice(2));
const buildOnly = args.has("--build-only");
const write = args.has("--write");

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const run = (cmd: string, argv: string[]) => execFileSync(cmd, argv, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const builtPath = (crate: string) => `${OUT}/${crate}.wasm`;

function versionOf(cmd: string, argv: string[]): string {
  try {
    return run(cmd, argv).split("\n")[0]!.trim();
  } catch {
    return "(not found)";
  }
}

// ---------- 1. build ----------
const rustc = versionOf("rustc", ["--version"]);
const stellar = versionOf("stellar", ["--version"]);
console.log(`toolchain: ${rustc}; ${stellar}`);
if (!rustc.startsWith(`rustc ${PINNED.rustc} `) || !stellar.startsWith(`stellar ${PINNED.stellar} `)) {
  console.warn(`warning: wasm/SHA256SUMS was built with rustc ${PINNED.rustc} and stellar ${PINNED.stellar}; hashes may differ`);
}
console.log("stellar contract build");
try {
  run("stellar", ["contract", "build"]);
} catch (e) {
  const err = e as { stdout?: string; stderr?: string };
  console.error(`stellar contract build failed\n${err.stdout ?? ""}${err.stderr ?? ""}`);
  process.exit(1);
}
const built: Record<string, string> = {};
for (const c of OURS) {
  const p = join(ROOT, builtPath(c));
  if (!existsSync(p)) {
    console.error(`missing after build: ${builtPath(c)}`);
    process.exit(1);
  }
  built[c] = sha256(p);
}

if (write) {
  const body = OURS.map((c) => `${built[c]}  ${builtPath(c)}`).join("\n") + "\n";
  writeFileSync(SUMS, body);
  console.log(`wrote ${OURS.length} hashes to wasm/SHA256SUMS`);
  process.exit(0);
}

// ---------- 2. build vs SHA256SUMS ----------
const pinned: Record<string, string> = {};
for (const line of readFileSync(SUMS, "utf8").split("\n")) {
  const m = /^([0-9a-f]{64})  (\S+)$/.exec(line.trim());
  if (m) pinned[m[2]!] = m[1]!;
}
let failed = false;
const rows: string[][] = [["contract", "local build", "wasm/SHA256SUMS", "result"]];
for (const c of OURS) {
  const want = pinned[builtPath(c)];
  const ok = want === built[c];
  if (!ok) failed = true;
  rows.push([c, built[c]!.slice(0, 16), want ? want.slice(0, 16) : "(missing)", ok ? "match" : "MISMATCH"]);
}
console.log("\nbuild vs wasm/SHA256SUMS");
table(rows);

if (buildOnly) {
  finish();
}

// ---------- 3. deployed vs build ----------
type Static = {
  network: { rpc: string; passphrase: string };
  contracts: Record<string, string>;
  /** Second guard and delegate on Blend's own TestnetV2 pool (npm run drill:blend-pool). */
  blendTestnetPool?: { pool: string; guard: string; rescue_delegate: string; migrator?: string; assets?: { USDC: string }; drill?: { account: string } };
  assets?: Record<string, { sac: string }>;
};
type Local = {
  /** The current protected and twin accounts (setup:testnet writes them). */
  users?: Record<string, { account?: string }>;
  demo?: { users?: Record<string, { account?: string }> };
};
const st = JSON.parse(readFileSync(join(ROOT, "deployments/testnet.json"), "utf8")) as Static;
const localPath = join(ROOT, "deployments/.demo-state.json");
const local = existsSync(localPath) ? (JSON.parse(readFileSync(localPath, "utf8")) as Local) : {};

/** [label, contract id, expected sha256, where the expectation comes from] */
const targets: [string, string, string, string][] = [];
for (const c of OURS) {
  const id = st.contracts[c];
  if (id) targets.push([c, id, built[c]!, "local build"]);
}
const bp = st.blendTestnetPool;
if (bp) {
  targets.push(["guard (Blend TestnetV2)", bp.guard, built.guard!, "local build"]);
  targets.push(["rescue_delegate (Blend TestnetV2)", bp.rescue_delegate, built.rescue_delegate!, "local build"]);
  if (bp.migrator) targets.push(["migrator (Blend TestnetV2)", bp.migrator, built.migrator!, "local build"]);
  if (bp.drill) targets.push(["account (Blend TestnetV2 drill)", bp.drill.account, built.account!, "local build"]);
}
for (const [name, path] of Object.entries(VENDORED)) {
  const id = st.contracts[name];
  if (id) targets.push([name, id, sha256(join(ROOT, path)), path]);
}
// Account instances are per run and live in the gitignored local state.
const accounts = new Map<string, string>();
// The current ones only: older builds' accounts stay in local.contracts under their old names.
for (const [k, u] of Object.entries(local.users ?? {})) if (u.account) accounts.set(`setup ${k}`, u.account);
for (const [k, u] of Object.entries(local.demo?.users ?? {})) if (u.account) accounts.set(`demo ${k}`, u.account);
for (const [k, id] of accounts) targets.push([`account (${k})`, id, built.account!, "local build"]);
if (accounts.size === 0) console.log("\nno per-run account ids in deployments/.demo-state.json: account instances not fetched");

const dir = mkdtempSync(join(tmpdir(), "parachute-verify-wasm-"));
const net = ["--rpc-url", st.network.rpc, "--network-passphrase", st.network.passphrase];
const drows: string[][] = [["contract", "id", "deployed", "expected", "from", "result"]];
try {
  for (const [label, id, want, from] of targets) {
    const out = join(dir, `${id}.wasm`);
    let got = "";
    try {
      run("stellar", ["contract", "fetch", "--id", id, "-o", out, ...net, "--quiet"]);
      got = sha256(out);
    } catch (e) {
      const err = e as { stderr?: string };
      failed = true;
      drows.push([label, short(id), "(fetch failed)", want.slice(0, 16), from, (err.stderr ?? "").trim().split("\n").pop() ?? ""]);
      continue;
    }
    const ok = got === want;
    if (!ok) failed = true;
    drows.push([label, short(id), got.slice(0, 16), want.slice(0, 16), from, ok ? "match" : "MISMATCH"]);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\ndeployed (${st.network.rpc}) vs expected`);
table(drows);

// ---------- 4. guard oracle vs pool oracle ----------
// The guard prices positions with the oracle it was constructed with; it must
// be the one the pool liquidates on. Imported here, not at the top: the
// --build-only path (CI's wasm-hashes job) runs without npm dependencies.
const { checkGuardOracle } = await import("../packages/core/src/guard-config.ts");
const { makeChain } = await import("../packages/core/src/chain.ts");
const chain = makeChain({ rpcUrl: st.network.rpc, passphrase: st.network.passphrase, explorer: "", log: () => {}, print: () => {}, warn: () => {} });
const guards: [string, string | undefined, string | undefined][] = [["guard", st.contracts.guard, st.contracts.pool]];
if (bp) guards.push(["guard (Blend TestnetV2)", bp.guard, bp.pool]);
const orows: string[][] = [["guard", "id", "pool", "guard oracle", "pool oracle", "result"]];
for (const [label, id, pool] of guards) {
  if (!id) continue;
  try {
    const r = await checkGuardOracle(chain, id, pool);
    if (!r.ok) failed = true;
    orows.push([label, short(id), short(r.pool), short(r.guardOracle), short(r.poolOracle), r.ok ? "match" : "MISMATCH"]);
  } catch (e) {
    failed = true;
    orows.push([label, short(id), pool ? short(pool) : "", "(read failed)", "", e instanceof Error ? e.message : String(e)]);
  }
}
console.log("\nguard oracle vs pool oracle (pool.get_config)");
table(orows);

// ---------- 5. migrator bound to the right guard ----------
// Each migrator reads its pool and debt asset from its guard at construction
// (contracts/migrator/src/lib.rs __constructor): check it names the guard,
// pool and debt asset this file lists next to it.
const { view } = await import("../packages/core/src/chain.ts");
const migrators: [string, string | undefined, string | undefined, string | undefined, string | undefined][] = [
  ["migrator", st.contracts.migrator, st.contracts.guard, st.contracts.pool, st.assets?.pusd?.sac],
];
if (bp) migrators.push(["migrator (Blend TestnetV2)", bp.migrator, bp.guard, bp.pool, bp.assets?.USDC]);
const mrows: string[][] = [["migrator", "id", "guard", "pool", "debt asset", "result"]];
for (const [label, id, guard, pool, debt] of migrators) {
  if (!id) continue;
  try {
    const cfg = await view<{ guard: string; pool: string; debt_asset: string }>(chain, id, "config");
    const ok = cfg.guard === guard && cfg.pool === pool && cfg.debt_asset === debt;
    if (!ok) failed = true;
    mrows.push([label, short(id), short(cfg.guard), short(cfg.pool), short(cfg.debt_asset), ok ? "match" : "MISMATCH"]);
  } catch (e) {
    failed = true;
    mrows.push([label, short(id), "(read failed)", "", "", e instanceof Error ? e.message : String(e)]);
  }
}
console.log("\nmigrator config vs its guard, pool and debt asset");
table(mrows);
finish();

function finish(): never {
  if (failed) {
    console.error("\nverify:wasm FAILED");
    process.exit(1);
  }
  console.log("\nverify:wasm OK");
  process.exit(0);
}

function short(id: string) {
  return `${id.slice(0, 8)}...`;
}

function table(r: string[][]) {
  const w = r[0]!.map((_, i) => Math.max(...r.map((row) => (row[i] ?? "").length)));
  for (const row of r) console.log("  " + row.map((c, i) => c.padEnd(w[i]!)).join("  "));
}
