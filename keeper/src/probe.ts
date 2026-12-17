// No-network probe: does @stellar/stellar-sdk 17.4.0 expose what the keeper
// needs to build CAP-71 delegated auth entries (SorobanAddressCredentialsWithDelegates)?
//
// Paths are under node_modules/@stellar/stellar-sdk/lib/esm/.

import * as S from "@stellar/stellar-sdk";

const checks: [string, unknown, string][] = [
  ["xdr.SorobanAddressCredentialsWithDelegates", S.xdr.SorobanAddressCredentialsWithDelegates, "xdr/generated/soroban-address-credentials-with-delegates.d.ts"],
  ["xdr.SorobanDelegateSignature", S.xdr.SorobanDelegateSignature, "xdr/generated/soroban-delegate-signature.d.ts"],
  ["xdr.SorobanCredentials.sorobanCredentialsAddressWithDelegates", S.xdr.SorobanCredentials.sorobanCredentialsAddressWithDelegates, "xdr/generated/soroban-credentials.d.ts"],
  ["xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress", S.xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress, "xdr/generated/hash-id-preimage.d.ts"],
  ["buildWithDelegatesEntry", S.buildWithDelegatesEntry, "base/auth.d.ts:314"],
  ["buildAuthorizationEntryPreimage", S.buildAuthorizationEntryPreimage, "base/auth.d.ts:249"],
  ["authorizeEntry", S.authorizeEntry, "base/auth.d.ts"],
  ["inspectAuthEntry", S.inspectAuthEntry, "base/auth.d.ts"],
  ["rpc.Server.prototype.simulateTransaction", S.rpc.Server.prototype.simulateTransaction, "rpc/server.d.ts:732 (authMode: rpc/api.d.ts:443)"],
];

let ok = true;
for (const [name, v, where] of checks) {
  const present = typeof v === "function";
  ok &&= present;
  console.log(`${present ? "ok     " : "MISSING"} ${name}  (${where})`);
}

// Round trip: wrap a V2 entry with the rescue delegate attached, as the keeper will.
const account = S.StrKey.encodeContract(Buffer.alloc(32, 1));
const delegate = S.StrKey.encodeContract(Buffer.alloc(32, 2));
const pool = S.StrKey.encodeContract(Buffer.alloc(32, 3));
const v2 = new S.xdr.SorobanAuthorizationEntry({
  credentials: S.xdr.SorobanCredentials.sorobanCredentialsAddressV2(
    new S.xdr.SorobanAddressCredentials({
      address: new S.Address(account).toScAddress(),
      nonce: 7n,
      signatureExpirationLedger: 0,
      signature: S.xdr.ScVal.scvVoid(),
    }),
  ),
  rootInvocation: new S.xdr.SorobanAuthorizedInvocation({
    function: S.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new S.xdr.InvokeContractArgs({ contractAddress: new S.Address(pool).toScAddress(), functionName: "submit", args: [] }),
    ),
    subInvocations: [],
  }),
});
const wrapped = S.buildWithDelegatesEntry({ entry: v2, validUntilLedgerSeq: 100, delegates: [{ address: delegate }] });
const back = S.xdr.SorobanAuthorizationEntry.fromXDR(wrapped.toXDR());
const info = S.inspectAuthEntry(back);
console.log(`round trip: ${info.credentialType}, signers ${info.signers.map((s) => s.address.slice(0, 6)).join(",")}, expiration ${info.signatureExpirationLedger}`);
ok &&= info.credentialType === "addressWithDelegates" && info.signers.length === 2;
if (!ok) process.exit(1);
