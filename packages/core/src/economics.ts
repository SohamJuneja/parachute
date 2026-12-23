// Keeper economics: a keeper sends a rescue only when the PUSD fee it earns is
// worth at least 1.5 times the network fee it pays in XLM, both valued at the
// demo oracle's prices. Below that, the rescue is dust and the keeper logs
// "skipped: not worth it". Pure: shared by the keeper (rescuer.ts) and the
// stress model (stress.ts).

const S7 = 10_000_000n;

/** fee earned must be >= network fee x MIN_FEE_RATIO_NUM / MIN_FEE_RATIO_DEN */
export const MIN_FEE_RATIO_NUM = 3n;
export const MIN_FEE_RATIO_DEN = 2n;

/**
 * Network fee of one rescue on testnet, in stroops of XLM: fee_charged of the
 * recorded rescue 2bc408e0 (Horizon /transactions/2bc408e0...: fee_charged
 * 30078, max_fee 35821). The stress model uses it when no simulation is at hand.
 */
export const EST_RESCUE_NETWORK_FEE = 30_078n;

export type Worth = {
  worth: boolean;
  /** USD, 7 decimals */
  feeUsd: bigint;
  /** USD, 7 decimals: the network fee alone, before the 1.5x */
  costUsd: bigint;
};

/**
 * `feePusd` and `networkFeeXlm` in 7-decimal token units, prices in 7 decimals.
 * Compared without rounding: feePusd * pusdPrice * 2 >= networkFee * xlmPrice * 3.
 */
export function rescueWorth(feePusd: bigint, networkFeeXlm: bigint, xlmPrice: bigint, pusdPrice: bigint): Worth {
  const feeV = feePusd * pusdPrice;
  const costV = networkFeeXlm * xlmPrice;
  return {
    worth: feeV * MIN_FEE_RATIO_DEN >= costV * MIN_FEE_RATIO_NUM,
    feeUsd: feeV / S7,
    costUsd: costV / S7,
  };
}

/** Thrown by the keeper when it decides not to send a rescue. */
export class NotWorthIt extends Error {
  readonly w: Worth;
  constructor(w: Worth, detail: string) {
    super(`skipped: not worth it (${detail})`);
    this.name = "NotWorthIt";
    this.w = w;
  }
}
