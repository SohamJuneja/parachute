// Built by web/vite.config.ts from research/blend_mainnet_liquidations.csv.
declare module "virtual:research" {
  const stats: import("../../packages/core/src/liquidation-stats.ts").LiquidationStats;
  export default stats;
}

// Built by web/vite.config.ts from research/backtest_fills.csv.
declare module "virtual:backtest" {
  const backtest: import("../vite.config.ts").Backtest;
  export default backtest;
}
