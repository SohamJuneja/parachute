// Reproducible wasm check for Parachute's own contracts.
//
// 1. Builds every contract with `stellar contract build`, the same command
//    scripts/setup-testnet.ts deploys from, then the OpenZeppelin workspace
//    (contracts/oz, soroban-sdk 28) the same way, and checks that its build
//    equals the copies committed in contracts/oz/wasm (the main workspace's
//    tests import those).
// 2. Compares the sha256 of each build with wasm/SHA256SUMS.
// 3. Unless --build-only: fetches the wasm behind each deployed contract with
//    `stellar contract fetch` and compares its sha256 with the local build
//    (our contracts) or with vendor/blend (the Blend v2.0.0 release wasms).
// 4. Unless --build-only: checks that each guard's configured oracle (read from
//    its instance storage) is its pool's oracle from pool.get_config()
//    (packages/core/src/guard-config.ts).
// 5. Unless --build-only: checks each migrator's and each OZ policy's config
//    (guard or delegate, pool, debt asset) against the ids listed next to it.
//
// Flags:
//   --build-only  steps 1 and 2 only (what CI runs: no network)
//   --write       rewrite wasm/SHA256SUMS (and contracts/oz/wasm) from this build, then stop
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
/** The OpenZeppelin workspace (contracts/oz): its own soroban-sdk 28 build, committed copies in contracts/oz/wasm. */
const OZ_DIR = "contracts/oz";
const OZ = ["oz_account", "parachute_policy"] as const;
const ozBuilt = (crate: string) => `${OZ_DIR}/${OUT}/${crate}.wasm`;
const ozCommitted = (crate: string) => `${OZ_DIR}/wasm/${crate}.wasm`;
const VENDORED: Record<string, string> = {
  backstop: "vendor/blend/v2.0.0/backstop_v2.0.0.wasm",
  pool_factory: "vendor/blend/v2.0.0/pool-factory_v2.0.0.wasm",
  pool: "vendor/blend/v2.0.0/pool_v2.0.0.wasm",
};

const args = new Set(process.argv.slice(2));
const buildOnly = args.has("--build-only");
const write = args.has("--write");

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const run = (cmd: string, argv: string[], cwd = ROOT) => execFileSync(cmd, argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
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
for (const [label, cwd] of [["main workspace", ROOT], [OZ_DIR, join(ROOT, OZ_DIR)]] as const) {
  try {
    run("stellar", ["contract", "build"], cwd);
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    console.error(`stellar contract build failed (${label})\n${err.stdout ?? ""}${err.stderr ?? ""}`);
    process.exit(1);
  }
}
/** SHA256SUMS path -> sha256 of this build. */
const built: Record<string, string> = {};
const sumsPaths = [...OURS.map(builtPath), ...OZ.map(ozBuilt)];
for (const rel of sumsPaths) {
  const p = join(ROOT, rel);
  if (!existsSync(p)) {
    console.error(`missing after build: ${rel}`);
    process.exit(1);
  }
  built[rel] = sha256(p);
}
const hashOf = (c: string) => built[(OURS as readonly string[]).includes(c) ? builtPath(c) : ozBuilt(c)]!;

if (write) {
  const body = sumsPaths.map((rel) => `${built[rel]}  ${rel}`).join("\n") + "\n";
  writeFileSync(SUMS, body);
  for (const c of OZ) writeFileSync(join(ROOT, ozCommitted(c)), readFileSync(join(ROOT, ozBuilt(c))));
  console.log(`wrote ${sumsPaths.length} hashes to wasm/SHA256SUMS and copied ${OZ.length} wasm to ${OZ_DIR}/wasm`);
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
for (const c of [...OURS, ...OZ]) {
  const rel = (OURS as readonly string[]).includes(c) ? builtPath(c) : ozBuilt(c);
  const want = pinned[rel];
  const ok = want === built[rel];
  if (!ok) failed = true;
  rows.push([c, built[rel]!.slice(0, 16), want ? want.slice(0, 16) : "(missing)", ok ? "match" : "MISMATCH"]);
}
console.log("\nbuild vs wasm/SHA256SUMS");
table(rows);

// The committed copies the main workspace's tests import (contracts/guard/tests/oz_account.rs).
const crows: string[][] = [["contract", "local build", ozCommitted("<name>"), "result"]];
for (const c of OZ) {
  const p = join(ROOT, ozCommitted(c));
  const got = existsSync(p) ? sha256(p) : "";
  const ok = got === hashOf(c);
  if (!ok) failed = true;
  crows.push([c, hashOf(c).slice(0, 16), got ? got.slice(0, 16) : "(missing)", ok ? "match" : "MISMATCH"]);
}
console.log("\nbuild vs committed copy");
table(crows);

if (buildOnly) {
  finish();
}

// ---------- 3. deployed vs build ----------
type Static = {
  network: { rpc: string; passphrase: string };
  contracts: Record<string, string>;
  /** Second guard and delegate on Blend's own TestnetV2 pool (npm run drill:blend-pool). */
  blendTestnetPool?: { pool: string; guard: string; rescue_delegate: string; migrator?: string; oz_policy?: string; assets?: { USDC: string }; drill?: { account: string } };
  /** OpenZeppelin support: the last `npm run drill:oz` account per pool (an OZ multisig example account). */
  oz?: { drill?: Record<string, { account: string }> };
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
  if (id) targets.push([c, id, hashOf(c), "local build"]);
}
if (st.contracts.oz_policy) targets.push(["parachute_policy", st.contracts.oz_policy, hashOf("parachute_policy"), "local build"]);
for (const [k, d] of Object.entries(st.oz?.drill ?? {})) targets.push([`oz_account (drill:oz ${k})`, d.account, hashOf("oz_account"), "local build"]);
const bp = st.blendTestnetPool;
if (bp) {
  targets.push(["guard (Blend TestnetV2)", bp.guard, hashOf("guard"), "local build"]);
  targets.push(["rescue_delegate (Blend TestnetV2)", bp.rescue_delegate, hashOf("rescue_delegate"), "local build"]);
  if (bp.migrator) targets.push(["migrator (Blend TestnetV2)", bp.migrator, hashOf("migrator"), "local build"]);
  if (bp.oz_policy) targets.push(["parachute_policy (Blend TestnetV2)", bp.oz_policy, hashOf("parachute_policy"), "local build"]);
  if (bp.drill) targets.push(["account (Blend TestnetV2 drill)", bp.drill.account, hashOf("account"), "local build"]);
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
for (const [k, id] of accounts) targets.push([`account (${k})`, id, hashOf("account"), "local build"]);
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

// ---------- 6. OZ policy bound to the right delegate ----------
// The policy reads its pool and debt asset from the rescue delegate at
// construction (contracts/oz/policy/src/lib.rs __constructor).
const policies: [string, string | undefined, string | undefined, string | undefined, string | undefined][] = [
  ["parachute_policy", st.contracts.oz_policy, st.contracts.rescue_delegate, st.contracts.pool, st.assets?.pusd?.sac],
];
if (bp) policies.push(["parachute_policy (Blend TestnetV2)", bp.oz_policy, bp.rescue_delegate, bp.pool, bp.assets?.USDC]);
const prows: string[][] = [["policy", "id", "delegate", "pool", "debt asset", "result"]];
for (const [label, id, delegate, pool, debt] of policies) {
  if (!id) continue;
  try {
    const cfg = await view<{ delegate: string; pool: string; debt_asset: string }>(chain, id, "config");
    const ok = cfg.delegate === delegate && cfg.pool === pool && cfg.debt_asset === debt;
    if (!ok) failed = true;
    prows.push([label, short(id), short(cfg.delegate), short(cfg.pool), short(cfg.debt_asset), ok ? "match" : "MISMATCH"]);
  } catch (e) {
    failed = true;
    prows.push([label, short(id), "(read failed)", "", "", e instanceof Error ? e.message : String(e)]);
  }
}
if (prows.length > 1) {
  console.log("\nOZ policy config vs its delegate, pool and debt asset");
  table(prows);
}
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
