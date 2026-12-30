// A passkey in software, for drills in Node: the two WebAuthn calls the Smart Account Kit makes
// (startRegistration, startAuthentication, as @simplewebauthn/browser answers them), backed by a
// P-256 key in memory. On chain it is indistinguishable from a phone's or a laptop's passkey: the
// account's signer is External(WebAuthn verifier, public key ++ credential id), and the verifier
// checks what any authenticator sends: clientDataJSON with type "webauthn.get" and the challenge,
// authenticatorData with the user-present and user-verified flags, and an ECDSA P-256 signature
// over authenticatorData ++ sha256(clientDataJSON) (OpenZeppelin stellar-contracts v0.8.0
// packages/accounts/src/verifiers/webauthn.rs). The key never leaves this process.

import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";

const b64u = (b: Uint8Array): string => Buffer.from(b).toString("base64url");
const sha256 = (b: Uint8Array | string): Buffer => createHash("sha256").update(b).digest();
/** authenticatorData flags: user present (UP) and user verified (UV) */
const UP_UV = 0x05;

// deno-lint-ignore no-explicit-any
type X = any;

export class SoftPasskey {
  private readonly keys = new Map<string, KeyObject>();
  private count = 0;
  readonly origin: string;
  readonly rpId: string;
  constructor(origin: string, rpId: string) {
    this.origin = origin;
    this.rpId = rpId;
  }

  startRegistration = async ({ optionsJSON }: { optionsJSON: X }): Promise<X> => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const id = b64u(randomBytes(32));
    this.keys.set(id, privateKey);
    const clientData = JSON.stringify({ type: "webauthn.create", challenge: optionsJSON.challenge, origin: this.origin, crossOrigin: false });
    return {
      id,
      rawId: id,
      type: "public-key",
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
      response: {
        clientDataJSON: b64u(Buffer.from(clientData)),
        attestationObject: "",
        publicKey: b64u(publicKey.export({ type: "spki", format: "der" })),
        publicKeyAlgorithm: -7,
        transports: ["internal"],
      },
    };
  };

  startAuthentication = async ({ optionsJSON }: { optionsJSON: X }): Promise<X> => {
    const allowed: string[] = (optionsJSON.allowCredentials ?? []).map((c: { id: string }) => c.id);
    const id = (allowed.length ? allowed : [...this.keys.keys()]).find((i) => this.keys.has(i));
    if (!id) throw new Error("SoftPasskey: no credential for this request");
    this.count += 1;
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.count);
    const authData = Buffer.concat([sha256(optionsJSON.rpId ?? this.rpId), Buffer.from([UP_UV]), counter]);
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: optionsJSON.challenge, origin: this.origin, crossOrigin: false }));
    const signature = sign("sha256", Buffer.concat([authData, sha256(clientData)]), { key: this.keys.get(id)!, dsaEncoding: "der" });
    return {
      id,
      rawId: id,
      type: "public-key",
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
      response: { authenticatorData: b64u(authData), clientDataJSON: b64u(clientData), signature: b64u(signature) },
    };
  };

  /** How many signatures it made. */
  get signatures(): number {
    return this.count;
  }
}
