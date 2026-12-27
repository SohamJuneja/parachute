// npm test: the error formatter and the transient-retry rules (no network).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { isTransient, resultCode, retry, RpcFailure, SimFailed, TryAgainLater, TxFailed, TxNotFound } from "./chain.ts";
import { contractCodes, describeError, ErrorNamer, retryableTxFailure } from "./errors.ts";

const quiet = { warn: () => {} };

test("describeError never prints [object Object]", () => {
  // The shape the SDK throws for a JSON-RPC error (lib/esm/rpc/jsonrpc.js:12-13).
  const rpcObj = { code: -32600, message: "invalid request", data: { why: "bad xdr" } };
  const plain = describeError(rpcObj);
  assert.doesNotMatch(plain, /\[object Object\]/);
  assert.match(plain, /-32600/);
  assert.match(plain, /invalid request/);
  assert.doesNotMatch(describeError({ some: "thing", n: 1n }), /\[object Object\]/);
  assert.equal(describeError("plain text"), "plain text");
});

test("a simulation failure shows the named contract error, or the host's own line", () => {
  const text = "HostError: Error(Contract, #402)\n\nEvent log (newest first):\n   0: [Diagnostic Event] ...";
  const sim = new SimFailed("lock@CABCDE: simulation failed\n" + text, text, []);
  assert.deepEqual(contractCodes(sim), [402]);
  assert.match(describeError(sim), /lock@CABCDE: simulation failed: Error\(Contract, #402\)/);
  const auth = "HostError: Error(Auth, InvalidAction)\n\nEvent log (newest first):";
  assert.match(describeError(new SimFailed("set_price@C: simulation failed\n" + auth, auth, [])), /Error\(Auth, InvalidAction\)/);
});

test("retry repeats transient failures up to 3 tries, never contract errors", async () => {
  let n = 0;
  const ok = await retry(quiet, "getAccount", async () => {
    n++;
    if (n < 3) throw new Error("timeout of 30000ms exceeded");
    return "ok";
  });
  assert.equal(ok, "ok");
  assert.equal(n, 3);

  n = 0;
  await assert.rejects(
    retry(quiet, "pollTransaction", async () => {
      n++;
      throw new TxNotFound("not found");
    }),
    TxNotFound,
  );
  assert.equal(n, 3, "gives up after 3 tries");

  // Testnet RPC under load answers simulateTransaction with this JSON-RPC error (seen in a clean-clone demo run).
  n = 0;
  const busy = await retry(quiet, "simulateTransaction", async () => {
    n++;
    if (n < 2) throw { code: -32004, message: "preflight queue full; retry later" };
    return "ok";
  });
  assert.equal(busy, "ok");
  assert.equal(n, 2, "a server that asks for a retry gets one");

  for (const permanent of [
    new SimFailed("x: simulation failed", "HostError: Error(Contract, #1211)", []),
    new TxFailed("x: tx FAILED", "ab", []),
    { code: -32602, message: "invalid params" },
  ]) {
    n = 0;
    await assert.rejects(
      retry(quiet, "simulateTransaction", async () => {
        n++;
        throw permanent;
      }),
    );
    assert.equal(n, 1, "not retried");
  }
});

test("transient classification", () => {
  assert.ok(isTransient(new TryAgainLater("send TRY_AGAIN_LATER")));
  assert.ok(isTransient(new TxNotFound("poll")));
  assert.ok(isTransient(new RpcFailure("getAccount", "HTTP 503", { status: 503, transient: true })));
  assert.ok(!isTransient(new SimFailed("x", "y", [])));
  assert.ok(!isTransient(new Error("timeout of 1ms exceeded")), "raw errors are classified by retry(), not here");
});

test("resultCode names transaction and operation results", () => {
  const X = xdr as unknown as Record<string, any>;
  const mk = (result: unknown) =>
    X.TransactionResult.fromXDR(new X.TransactionResult({ feeCharged: X.Int64.fromString("100"), result, ext: X.TransactionResultExt.v0() }).toXDR());
  assert.equal(resultCode(mk(X.TransactionResultResult.txBadSeq())), "txBadSeq");
  const trapped = X.OperationResult.opInner(X.OperationResultTr.invokeHostFunction(X.InvokeHostFunctionResult.invokeHostFunctionTrapped()));
  assert.equal(resultCode(mk(X.TransactionResultResult.txFailed([trapped]))), "txFailed (invokeHostFunction: invokeHostFunctionTrapped)");
});

test("the demo oracle's UnknownAsset (406) is named", () => {
  const oracle = "C" + "A".repeat(55);
  const namer = new ErrorNamer({ contracts: { demo_oracle: oracle }, users: {}, assets: {} } as never);
  const text = `HostError: Error(Contract, #406)\n\nEvent log (newest first):\n   0: [Diagnostic Event] contract:${oracle}, topics:[error, Error(Contract, #406)], data:"escalating error to panic"`;
  const e = new SimFailed(`set_price@CAAAAA: simulation failed\n${text}`, text, []);
  assert.match(describeError(e, namer), /OracleError::UnknownAsset/);
});

test("the migrator's errors (601-607) are named, on both pools", () => {
  const mig = "C" + "B".repeat(55);
  const mig2 = "C" + "D".repeat(55);
  const namer = new ErrorNamer({ contracts: { migrator: mig }, users: {}, assets: {}, blendTestnetPool: { migrator: mig2 } } as never);
  for (const [code, name] of [[601, "NotOwner"], [604, "BalanceChanged"], [606, "EndHfTooLow"]] as const) {
    const text = `HostError: Error(Contract, #${code})\n\nEvent log (newest first):\n   0: [Diagnostic Event] contract:${mig}, topics:[error, Error(Contract, #${code})], data:"escalating error to panic"`;
    assert.match(describeError(new SimFailed(`migrate@CBBBBB: simulation failed\n${text}`, text, []), namer), new RegExp(`MigrateError::${name}`));
  }
  assert.equal(namer.name(mig2, 605).name, "MigrateError::TooManySteps");
});

test("a callee's error relayed by the migrator is named once, by the callee", () => {
  const mig = "C" + "B".repeat(55);
  const pool = "C" + "E".repeat(55);
  const namer = new ErrorNamer({ contracts: { migrator: mig, pool }, users: {}, assets: {} } as never);
  const line = (c: string) => `   [Diagnostic Event] contract:${c}, topics:[error, Error(Contract, #1205)], data:"escalating"`;
  const text = `HostError: Error(Contract, #1205)\n\nEvent log (newest first):\n${line(mig)}\n${line(pool)}`;
  const out = describeError(new SimFailed(`probe: simulation failed\n${text}`, text, []), namer);
  assert.match(out, /PoolError::InvalidHf \(1205\)/);
  assert.doesNotMatch(out, /unknown #1205/);
});

test("608 is named, and only ledger-dependent host refusals are retryable", () => {
  const mig = "C" + "B".repeat(55);
  const namer = new ErrorNamer({ contracts: { migrator: mig }, users: {}, assets: {} } as never);
  assert.equal(namer.name(mig, 608).name, "MigrateError::NotWalletsAccount");
  const ev = (topics: xdr.ScVal[], data: xdr.ScVal) =>
    new xdr.DiagnosticEvent({
      inSuccessfulContractCall: false,
      event: new xdr.ContractEvent({ ext: xdr.ExtensionPoint.v0(), contractId: null, type: xdr.ContractEventType.diagnostic, body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })) }),
    });
  const footprint = ev([xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceStorage(xdr.ScErrorCode.scecExceededLimit))], xdr.ScVal.scvVec([xdr.ScVal.scvString("trying to access contract data key outside of the footprint")]));
  const endHf = ev([xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(606))], xdr.ScVal.scvString("escalating error to panic"));
  const tx = (msg: string, events: xdr.DiagnosticEvent[]) => new TxFailed(`migrate: tx 00 FAILED: ${msg}`, "00", events);
  assert.equal(retryableTxFailure(tx("txFailed (invokeHostFunction: invokeHostFunctionTrapped)", [footprint])), true);
  assert.equal(retryableTxFailure(tx("txFailed (invokeHostFunction: invokeHostFunctionResourceLimitExceeded)", [])), true);
  assert.equal(retryableTxFailure(tx("txFailed (invokeHostFunction: invokeHostFunctionTrapped)", [endHf])), false, "a contract's refusal (606) repeats");
  assert.equal(retryableTxFailure(tx("txFailed (invokeHostFunction: invokeHostFunctionTrapped)", [])), false, "no reason known: do not resend");
  assert.equal(retryableTxFailure(new Error("outside of the footprint")), false, "only a failed transaction");
});

/** A diagnostic event: 'error' events have the symbol "error" as their first topic. */
const diag = (contract: string | null, topics: xdr.ScVal[], data: xdr.ScVal) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: contract ? (new Address(contract).toScAddress().value as never) : null,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
    }),
  });
const errTopics = (e: xdr.ScError) => [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(e)];
const escalating = xdr.ScVal.scvString("escalating Ok(ScErrorType::Contract) frame-exit to Err");

test("fromEvents names the error that failed the call, once, by the contract that raised it; a recovered error is not it", () => {
  const guard = StrKey.encodeContract(Buffer.alloc(32, 1));
  const pool = StrKey.encodeContract(Buffer.alloc(32, 2));
  const namer = new ErrorNamer({ contracts: { guard, pool }, users: {}, assets: {} } as never);
  const events = [
    // The pool failed a call the guard made with try_ (InvalidHf 1205), and the guard went on: recovered.
    diag(pool, errTopics(xdr.ScError.sceContract(1205)), escalating),
    // A contract event of the guard's own with an Error value as a topic: not an error event.
    diag(guard, [xdr.ScVal.scvSymbol("note"), xdr.ScVal.scvError(xdr.ScError.sceContract(999))], xdr.ScVal.scvVoid()),
    // Then the guard refused: it raised HfAboveTrigger (302), and the host reports the failed call with it.
    diag(guard, errTopics(xdr.ScError.sceContract(302)), escalating),
    diag(null, errTopics(xdr.ScError.sceContract(302)), xdr.ScVal.scvVec([xdr.ScVal.scvString("contract call failed"), xdr.ScVal.scvSymbol("rescue"), xdr.ScVal.scvVec([])])),
  ];
  assert.deepEqual(namer.fromEvents(events), [{ contract: guard, role: "guard", code: 302, name: "GuardError::HfAboveTrigger" }]);
  const out = describeError(new SimFailed("rescue: simulation failed", "", events), namer);
  assert.match(out, /GuardError::HfAboveTrigger \(302\)/);
  assert.doesNotMatch(out, /1205|InvalidHf|999/);

  // The order matters, not the code: with the pool's error last, it is the failure.
  assert.deepEqual(namer.fromEvents([events[2]!, events[0]!]).map((e) => e.code), [1205]);
});

test("fromEvents: a refusal in __check_auth is named by the contract that raised it, from the host's failed-authentication data", () => {
  const delegate = StrKey.encodeContract(Buffer.alloc(32, 3));
  const account = StrKey.encodeContract(Buffer.alloc(32, 4));
  const namer = new ErrorNamer({ contracts: { rescue_delegate: delegate }, users: {}, assets: {} } as never);
  const failedAuth = diag(
    null,
    errTopics(xdr.ScError.sceAuth(xdr.ScErrorCode.scecInvalidAction)),
    xdr.ScVal.scvVec([xdr.ScVal.scvString("failed account authentication with error"), new Address(account).toScVal(), xdr.ScVal.scvError(xdr.ScError.sceContract(206))]),
  );
  const events = [
    // A recovered error first, then the delegate's refusal (WrongParties 206), the account passing it up, and the host's auth failure.
    diag(delegate, errTopics(xdr.ScError.sceContract(201)), escalating),
    diag(delegate, errTopics(xdr.ScError.sceContract(206)), escalating),
    diag(account, errTopics(xdr.ScError.sceContract(206)), xdr.ScVal.scvString("delegate_account_auth")),
    failedAuth,
  ];
  assert.deepEqual(namer.fromEvents(events), [{ contract: delegate, role: "rescue_delegate", code: 206, name: "RescueError::WrongParties" }]);

  // A host refusal with no contract error behind it, after a recovered one: nothing to name.
  const unauthorized = diag(null, errTopics(xdr.ScError.sceAuth(xdr.ScErrorCode.scecInvalidAction)), xdr.ScVal.scvVec([xdr.ScVal.scvString("Unauthorized function call for address"), new Address(account).toScVal()]));
  assert.deepEqual(namer.fromEvents([events[0]!, unauthorized]), []);
});
