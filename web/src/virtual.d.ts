// Built by web/vite.config.ts from research/blend_mainnet_liquidations.csv.
declare module "virtual:research" {
  const stats: import("../../packages/core/src/liquidation-stats.ts").LiquidationStats;
  export default stats;
}
