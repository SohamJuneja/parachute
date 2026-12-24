// npm run drill:blend-pool
//
// Parachute on Blend's own testnet pool (TestnetV2), not ours. Sent for real.
//
// Ids: blend-capital/blend-utils testnet.contracts.json at b05242df
// (https://github.com/blend-capital/blend-utils/blob/b05242df30b6b6caf9d317646f754541824a5a8b/testnet.contracts.json):
// TestnetV2 pool, oraclemock, XLM and USDC. The USDC issuer is blend-ui's
// NEXT_PUBLIC_USDC_ISSUER (https://github.com/blend-capital/blend-ui/blob/eea41c0cedc734ac23e7746c691b6633d9acd166/.env.testnet).
// The pool's oracle is Script3's mock SEP-40 oracle: prices change only when its
// admin calls set_price or set_price_stable (mock-sep-40/src/mock_sep_40.rs:74-93
// at script3/sep-40-oracle ffd0fae7), so this drill makes the risk by borrowing
// close to the limit instead of moving a price.
//
// 1. The guard and the rescue delegate take one pool at construction
//    (contracts/guard/src/lib.rs __constructor, contracts/rescue_delegate/src/lib.rs
//    __constructor), so TestnetV2 gets its own pair, deployed from the wasm
//    already uploaded (deployments/testnet.json wasm.guard, wasm.rescue_delegate)
//    and recorded under blendTestnetPool. Reused when it exists.
// 2. A fresh owner key (friendbot), and Blend's testnet faucet for it
//    (blend-ui src/contexts/wallet.tsx:809-837: GET <faucet>/getAssets?userId=<G>
//    returns a transaction the user signs). The faucet is optional here: the
//    loan's own USDC is the reserve.
// 3. Deploy a Parachute account for the owner, friendbot funds it, supply XLM,
//    register with the TestnetV2 guard, borrow USDC until HF is just under 1.04
//    (trigger 1.05).
// 4. The keeper (.keys/keeper.json) rescues it through the TestnetV2 guard.
// Prints every transaction link, HF before and after, and the fee.

import { Asset, Keypair, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import * as core from "../packages/core/src/index.ts";
import type { BlendTestnetPool, Deployment } from "../packages/core/src/index.ts";
import { chain, contractIdFor, explain, loadKey, loadState, log, REQ, request, S7, saltFor, saveState, sv, txLink } from "./lib/net.ts";

const SOURCE = "https://github.com/blend-capital/blend-utils/blob/b05242df30b6b6caf9d317646f754541824a5a8b/testnet.contracts.json";
const POOL = "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF";
const ORACLE = "CAZOKR2Y5E2OSWSIBRVZMJ47RUTQPIGVWSAQ2UISGAVC46XKPGDG5PKI";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC = "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU";
const USDC_ISSUER = "GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56";
const FAUCET = "https://ewqw4hx7oa.execute-api.us-east-1.amazonaws.com";

const COLLATERAL = 2_000n * S7; // XLM supplied; friendbot gives the account 10,000
const TRIGGER = 10_500_000n;
const TARGET = 11_500_000n;
const CAP = 500n * S7;
const HF_AIM = 10_399_000n; // one borrow lands HF just under 1.04
const S12 = 1_000_000_000_000n;

type Reserve = { config: { c_factor: number; l_factor: number }; data: { b_rate: bigint; d_rate: bigint } };
type PriceData = { price: bigint; timestamp: bigint };

function need<T>(v: T | undefined | null, what: string): T {
  if (v === undefined || v === null) throw new Error(`missing ${what}`);
  return v;
}

async function main(): Promise<void> {
  const st = need(loadState(), "deployments/testnet.json");
  const admin = need(loadKey("admin"), ".keys/admin.json");
  const keeperKp = need(loadKey("keeper"), ".keys/keeper.json");
  const links: [string, string][] = [];
  const sent = (label: string, hash: string | undefined) => {
    if (!hash) return;
    links.push([label, hash]);
    log(`  ${label}: ${txLink(hash)}`);
  };
  const view = <T>(contract: string, method: string, args: Parameters<typeof core.read>[4] = []) => core.read<T>(chain, admin.publicKey(), contract, method, args);

  // The SAC id of USDC:<issuer> must be the pool's USDC reserve.
  const usdcSac = new Asset("USDC", USDC_ISSUER).contractId(st.network.passphrase);
  if (usdcSac !== USDC) throw new Error(`USDC:${USDC_ISSUER} is ${usdcSac}, not the pool's ${USDC}`);
  const poolCfg = await view<{ oracle: string; status: number }>(POOL, "get_config");
  if (poolCfg.oracle !== ORACLE) throw new Error(`TestnetV2 oracle is ${poolCfg.oracle}, not ${ORACLE}`);
  log(`TestnetV2 pool ${POOL}: status ${poolCfg.status}, oracle ${ORACLE}`);

  // ---------- 1. guard and delegate for TestnetV2 ----------
  const guardWasm = need(st.wasm.guard, "wasm.guard");
  const delegateWasm = need(st.wasm.rescue_delegate, "wasm.rescue_delegate");
  // Salts named after both wasm hashes: a new build gets a new pair.
  const tag = `${guardWasm.slice(0, 8)}${delegateWasm.slice(0, 8)}`;
  const gSalt = saltFor(st.runId, `blend-testnet:guard:${tag}`);
  const dSalt = saltFor(st.runId, `blend-testnet:rescue_delegate:${tag}`);
  const guardId = contractIdFor(admin.publicKey(), gSalt);
  const delegateId = contractIdFor(admin.publicKey(), dSalt);
  const prev = st.blendTestnetPool;
  const bp: BlendTestnetPool = {
    source: SOURCE,
    pool: POOL,
    oracle: ORACLE,
    assets: { XLM, USDC },
    usdcIssuer: USDC_ISSUER,
    guard: guardId,
    rescue_delegate: delegateId,
    deployedWasm: { guard: guardWasm, rescue_delegate: delegateWasm },
    txs: prev?.guard === guardId ? { ...prev.txs } : {},
    drill: prev?.guard === guardId ? prev.drill : undefined,
  };
  if (!(await core.contractExists(chain, delegateId))) {
    const d = await core.deployContract(chain, admin, delegateWasm, dSalt, [sv.addr(guardId), sv.addr(POOL), sv.addr(USDC)], "deploy TestnetV2 rescue_delegate");
    bp.txs.deploy_rescue_delegate = need(d.hash, "delegate deploy hash");
  }
  sent("deploy rescue_delegate for TestnetV2", bp.txs.deploy_rescue_delegate);
  if (!(await core.contractExists(chain, guardId))) {
    // The guard reads the oracle from pool.get_config() itself (contracts/guard/src/lib.rs).
    const g = await core.deployContract(chain, admin, guardWasm, gSalt, [sv.addr(POOL), sv.addr(USDC), sv.addr(delegateId)], "deploy TestnetV2 guard");
    bp.txs.deploy_guard = need(g.hash, "guard deploy hash");
  }
  sent("deploy guard for TestnetV2", bp.txs.deploy_guard);
  st.blendTestnetPool = bp;
  saveState(st);
  log(`guard ${guardId}, rescue_delegate ${delegateId} (wasm ${guardWasm.slice(0, 8)}, ${delegateWasm.slice(0, 8)})`);
  const oc = await core.assertGuardOracle(chain, guardId, POOL);
  log(`TestnetV2 guard oracle ${oc.guardOracle} = pool oracle (get_config)`);

  // The keeper and the error namer see this pool as "the" deployment.
  const bst: Deployment = {
    ...st,
    contracts: { ...st.contracts, pool: POOL, guard: guardId, rescue_delegate: delegateId, demo_oracle: ORACLE },
    assets: { ...st.assets, xlm: { code: "XLM", sac: XLM }, pusd: { code: "USDC", issuer: USDC_ISSUER, sac: USDC } },
  };

  // ---------- 2. fresh owner, faucet ----------
  const owner = Keypair.random();
  await chain.server.requestAirdrop(owner.publicKey());
  log(`owner ${owner.publicKey()} (fresh, friendbot funded; its key is not saved)`);
  try {
    const res = await fetch(`${FAUCET}/getAssets?userId=${owner.publicKey()}`);
    const body = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
    const tx = TransactionBuilder.fromXDR(body, st.network.passphrase);
    tx.sign(owner);
    const r = await core.sendAndPoll(chain, tx as Parameters<typeof core.sendAndPoll>[1], "Blend testnet faucet");
    sent("Blend testnet faucet (getAssets)", r.hash);
    const got = await view<bigint>(USDC, "balance", [sv.addr(owner.publicKey())]);
    log(`  faucet: owner holds ${core.fmt7(got)} USDC`);
  } catch (e) {
    log(`  faucet not used: ${explain(e)}`);
  }

  // ---------- 3. account, collateral, register, borrow ----------
  const dep = await core.deployContract(chain, owner, need(st.wasm.account, "wasm.account"), saltFor(st.runId, `blend-drill:${Date.now().toString(36)}`), [sv.addr(owner.publicKey()), sv.addr(delegateId)], "deploy account");
  const account = dep.id;
  sent("deploy Parachute account", dep.hash);
  log(`account ${account}`);
  await chain.server.fundAddress(account);
  const sign = { owners: { [account]: owner.publicKey() } };
  const self3 = [sv.addr(account), sv.addr(account), sv.addr(account)];
  const submit = async (label: string, type: number, asset: string, amount: bigint) =>
    sent(label, (await core.invoke(chain, owner, POOL, "submit", [...self3, sv.vec([request(type, asset, amount)])], sign)).hash);

  await submit(`supply ${core.fmt7(COLLATERAL)} XLM`, REQ.SUPPLY_COLLATERAL, XLM, COLLATERAL);
  sent("guard.register (trigger 1.05, target 1.15, cap 500 USDC)", (await core.invoke(chain, owner, guardId, "register", [sv.addr(account), sv.i128(TRIGGER), sv.i128(TARGET), sv.i128(CAP)], sign)).hash);

  // Borrow D with HF = C / (D / l) just under HF_AIM, from Blend's own numbers
  // (health_factor.rs: collateral b * b_rate * c_factor * price, liability
  // d * d_rate / l_factor * price), then check with the guard and top up.
  const stellar = (a: string) => sv.vec([xdr.ScVal.scvSymbol("Stellar"), sv.addr(a)]);
  const [rx, ru, px, pu] = await Promise.all([
    view<Reserve>(POOL, "get_reserve", [sv.addr(XLM)]),
    view<Reserve>(POOL, "get_reserve", [sv.addr(USDC)]),
    view<PriceData>(ORACLE, "lastprice", [stellar(XLM)]),
    view<PriceData>(ORACLE, "lastprice", [stellar(USDC)]),
  ]);
  log(`oracle: XLM $${core.fmt7(BigInt(px.price))}, USDC $${core.fmt7(BigInt(pu.price))}; XLM c_factor ${rx.config.c_factor}, USDC l_factor ${ru.config.l_factor}`);
  const pos = await view<{ collateral: Record<string, bigint> }>(POOL, "get_positions", [sv.addr(account)]);
  const bTokens = BigInt(Object.values(pos.collateral)[0] ?? 0n);
  const cBase = (((bTokens * BigInt(rx.data.b_rate)) / S12) * BigInt(rx.config.c_factor) / S7) * BigInt(px.price) / S7;
  const debt = ((cBase * S7) / HF_AIM) * BigInt(ru.config.l_factor) / S7 * S7 / BigInt(pu.price) + 1n;
  await submit(`borrow ${core.fmt7(debt)} USDC`, REQ.BORROW, USDC, debt);
  let hf = await view<bigint>(guardId, "health", [sv.addr(account)]);
  log(`HF after the borrow: ${core.fmt7(hf)}`);
  if (hf >= TRIGGER) {
    const extra = (debt * (hf - HF_AIM)) / HF_AIM + 1_000n; // only if rates moved a lot
    await submit(`borrow ${core.fmt7(extra)} more USDC`, REQ.BORROW, USDC, extra);
    hf = await view<bigint>(guardId, "health", [sv.addr(account)]);
    log(`HF now ${core.fmt7(hf)}`);
  }
  if (hf >= TRIGGER) throw new Error(`HF ${core.fmt7(hf)} is not below the trigger`);
  const reserve = await view<bigint>(USDC, "balance", [sv.addr(account)]);
  log(`account holds ${core.fmt7(reserve)} USDC (its borrow) as the rescue reserve`);

  // ---------- 4. keeper rescue ----------
  const keeper = new core.Keeper(chain, bst, keeperKp);
  keeper.namer.addAccount(account, "drill account");
  const trust = await keeper.ensureTrustline();
  sent("keeper USDC trustline", trust?.hash);
  const startLedger = (await chain.server.getLatestLedger()).sequence;
  const res = await keeper.rescue("Blend TestnetV2 drill", account, delegateId);
  sent("guard.rescue on Blend's TestnetV2 pool", res.hash);
  const hfLive = await view<bigint>(guardId, "health", [sv.addr(account)]);
  const hist = await core.rescueHistory(chain, bst, account, startLedger);
  const ev = hist.lines.find((l) => l.hash === res.hash);
  log(`rescue: HF ${core.fmt7(res.report.hf_before)} -> ${core.fmt7(res.report.hf_after)} (live ${core.fmt7(hfLive)}), repaid ${core.fmt7(res.report.repaid)} USDC, fee ${core.fmt7(res.report.fee)} USDC (${res.report.fee_bps} bps)`);
  log(`guard rescue event: ${ev ? "found" : "NOT FOUND"}`);

  bp.drill = {
    at: new Date().toISOString(),
    account,
    rescue: res.hash,
    hfBefore: core.fmt7(res.report.hf_before),
    hfAfter: core.fmt7(res.report.hf_after),
    repaid: core.fmt7(res.report.repaid),
    fee: core.fmt7(res.report.fee),
    feeBps: String(res.report.fee_bps),
  };
  st.blendTestnetPool = bp;
  saveState(st);

  console.log("\ntransactions:");
  for (const [l, h] of links) console.log(`  ${l}: ${txLink(h)}`);
  const ok = !!ev && res.report.hf_after >= TRIGGER;
  console.log(`\nBlend TestnetV2 drill ${ok ? "OK" : "FAILED"}`);
  if (!ok) process.exitCode = 1;
}

main().catch((e) => {
  console.error(explain(e));
  process.exit(1);
});
