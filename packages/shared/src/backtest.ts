import { z } from "zod";
import { VerdictLabelSchema } from "./brief.js";

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");

/**
 * One replayable recommendation: what an agent (or a rule-based strategy)
 * said about a ticker on a given date. Stored briefs map onto this shape
 * (ticker, as_of, verdict, confidence); the sma-cross demo strategy emits
 * the same shape from real crossover signals.
 */
export const RecommendationSchema = z.object({
  ticker: z.string().min(1),
  /** Point-in-time date the recommendation was made (data through this close). */
  asOf: DateStr,
  verdict: VerdictLabelSchema,
  confidence: z.number().min(0).max(1),
});
export type Recommendation = z.infer<typeof RecommendationSchema>;

export const BacktestStrategySchema = z.enum(["sma-cross", "briefs"]);
export type BacktestStrategy = z.infer<typeof BacktestStrategySchema>;

/** One point of the (possibly downsampled) equity curve; both start at 100. */
export const EquityPointSchema = z.object({
  date: DateStr,
  strategy: z.number(),
  baseline: z.number(),
});
export type EquityPoint = z.infer<typeof EquityPointSchema>;

export const BacktestMetricsSchema = z.object({
  /** Final equity / starting equity − 1. */
  totalReturn: z.number(),
  /** Worst peak-to-trough equity decline, ≤ 0. */
  maxDrawdown: z.number(),
  /** Annualized Sharpe (rf = 0, daily returns × √252); null when undefined. */
  sharpe: z.number().nullable(),
  /** Winning closed long episodes / total episodes; null when no trades. */
  winRate: z.number().nullable(),
  /** Number of long episodes (entry → exit round trips, open ones marked at end). */
  trades: z.number().int().nonnegative(),
});
export type BacktestMetrics = z.infer<typeof BacktestMetricsSchema>;

/** Response of `GET /api/backtest` and the CLI. */
export const BacktestResultSchema = z.object({
  strategy: BacktestStrategySchema,
  tickers: z.array(z.string().min(1)).min(1),
  from: DateStr,
  to: DateStr,
  tradingDays: z.number().int().nonnegative(),
  recommendationCount: z.number().int().nonnegative(),
  /** Human-readable statement of the verdict→position rule applied. */
  rule: z.string().min(1),
  curve: z.array(EquityPointSchema),
  metrics: z.object({
    strategy: BacktestMetricsSchema,
    baseline: BacktestMetricsSchema,
  }),
});
export type BacktestResult = z.infer<typeof BacktestResultSchema>;
