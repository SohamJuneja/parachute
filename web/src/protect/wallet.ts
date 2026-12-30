// Who signs: the visitor's wallet through Stellar Wallets Kit, or a test key
// kept in this browser. Either way the page asks for one signature per action:
// the transaction's source is the signer's G address, which also owns the
// Parachute account (see packages/core/src/protect.ts).
//
// Stellar Wallets Kit 2.8.0 (npm @creit.tech/stellar-wallets-kit, same as JSR
// @creit-tech/stellar-wallets-kit 2.8.0): StellarWalletsKit.init({ modules,
// network }), authModal() returns the chosen address, signTransaction(xdr,
// { networkPassphrase, address }) returns { signedTxXdr }
// (esm/sdk/kit.js:10-26, 81-86, 191-233). Its Varial module calls the
// wallet's signTransaction (esm/sdk/modules/varial.module.js).

import { Keypair, Networks, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";

export type Signer = {
  /** "passkey": the account's owner is a passkey (session.ts usePasskey); this signer is the fee key that sends its transactions */
  kind: "testkey" | "wallet" | "passkey";
  address: string;
  /** "Test key", "Varial", ... */
  label: string;
  signTx(tx: Transaction): Promise<Transaction>;
  disconnect(): Promise<void>;
};

const TEST_KEY = "parachute.protect.testkey";

/** The test key from this browser's storage, or a new one (a throwaway testnet key, never sent anywhere). */
export function testKey(fresh = false): Keypair {
  const saved = fresh ? null : localStorage.getItem(TEST_KEY);
  if (saved) {
    try {
      return Keypair.fromSecret(saved);
    } catch {
      /* corrupt entry: make a new key */
    }
  }
  const kp = Keypair.random();
  localStorage.setItem(TEST_KEY, kp.secret());
  return kp;
}

export function testKeySigner(kp: Keypair): Signer {
  return {
    kind: "testkey",
    address: kp.publicKey(),
    label: "test key",
    async signTx(tx) {
      tx.sign(kp);
      return tx;
    },
    async disconnect() {},
  };
}

const FEE_KEY = "parachute.protect.passkey.fee";

/**
 * The passkey path's fee key from this browser's storage, or a new one: every
 * transaction's source, so it signs the envelope and pays the fee, and the
 * Smart Account Kit's deployer, so the account's address follows from it and
 * the passkey. It is no signer on the account. Friendbot funds it.
 */
export function feeKey(): Keypair {
  const saved = localStorage.getItem(FEE_KEY);
  if (saved) {
    try {
      return Keypair.fromSecret(saved);
    } catch {
      /* corrupt entry: make a new key */
    }
  }
  const kp = Keypair.random();
  localStorage.setItem(FEE_KEY, kp.secret());
  return kp;
}

export function feeKeySigner(kp: Keypair): Signer {
  return {
    kind: "passkey",
    address: kp.publicKey(),
    label: "passkey",
    async signTx(tx) {
      tx.sign(kp);
      return tx;
    },
    async disconnect() {},
  };
}

/** Opens the Wallets Kit picker. The kit is loaded only here, so test-key visitors never download it. */
export async function connectWallet(): Promise<Signer> {
  const { StellarWalletsKit, Networks: KitNetworks } = await import("@creit.tech/stellar-wallets-kit");
  const { defaultModules } = await import("@creit.tech/stellar-wallets-kit/modules/utils");
  StellarWalletsKit.init({ modules: defaultModules(), network: KitNetworks.TESTNET });
  const { address } = await StellarWalletsKit.authModal();
  const label = (() => {
    try {
      return StellarWalletsKit.selectedModule.productName;
    } catch {
      return "wallet";
    }
  })();
  try {
    const n = await StellarWalletsKit.getNetwork();
    if (n.networkPassphrase && n.networkPassphrase !== Networks.TESTNET) {
      throw new Error(`${label} is set to "${n.network}". Switch it to Testnet and connect again.`);
    }
  } catch (e) {
    // Some wallets cannot report their network; signing still names the testnet passphrase.
    if (e instanceof Error && e.message.includes("Switch it to Testnet")) throw e;
  }
  return {
    kind: "wallet",
    address,
    label,
    async signTx(tx) {
      const { signedTxXdr } = await StellarWalletsKit.signTransaction(tx.toXDR(), { networkPassphrase: Networks.TESTNET, address });
      return TransactionBuilder.fromXDR(signedTxXdr, Networks.TESTNET) as Transaction;
    },
    async disconnect() {
      await StellarWalletsKit.disconnect();
    },
  };
}

/** A wallet error as text: the kit rejects with { code, message } objects, not Errors. A passkey prompt the visitor closed is a NotAllowedError. */
export function walletError(e: unknown): string | null {
  const name = e && typeof e === "object" ? String((e as { name?: unknown }).name ?? "") : "";
  const msg = e instanceof Error ? e.message : "";
  if (name === "NotAllowedError" || /NotAllowedError|timed out or was not allowed/.test(msg)) return "The passkey prompt was closed or timed out, so nothing was signed";
  if (e && typeof e === "object" && !(e instanceof Error) && "message" in e) {
    const o = e as { code?: unknown; message?: unknown };
    return `${String(o.message)}${o.code !== undefined ? ` (wallet code ${String(o.code)})` : ""}`;
  }
  return null;
}
