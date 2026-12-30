// SDF's Smart Account Kit, which /protect's passkey path is built on (oz-passkey.ts): its version,
// what SDF says of its audit status, and the WebAuthn verifier it checks passkeys with. Constants
// only, so a page can name them without loading the kit.

/** The kit this path is built on, and what SDF says of it. */
export const PASSKEY_KIT = {
  name: "smart-account-kit",
  version: "0.11.1",
  repo: "https://github.com/stellar/smart-account-kit",
  release: "https://github.com/stellar/smart-account-kit/releases/tag/v0.11.1",
  /** one line for the connect step */
  short: "SDF's Smart Account Kit is not audited yet, so this path is testnet only.",
  /** the kit's README, "Security status" (v0.11.1) */
  audit:
    "SDF's Smart Account Kit is unaudited: its README says the SDK, demo, relayer proxy and indexer integration have not received an independent third-party security audit. OpenZeppelin's audit of the smart-account contracts (rc v0.7.0) has a different scope.",
  /**
   * SDF's WebAuthn verifier on testnet, the kit's default (demo/.env.example
   * VITE_WEBAUTHN_VERIFIER_ADDRESS, docs/deployments-protocol-27-2026-07-09.md;
   * stellar-contracts 1e513890). It checks a passkey signature for the account.
   */
  verifier: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F",
} as const;
