import { z } from "zod";
import { PriceSeriesCitationSchema } from "./citations.js";

const DateStringSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");

/** Wrap a stat value with the price-series citation that produced it. */
const cited = <T extends z.ZodType>(value: T) =>
  z.object({
    value,
    citation: PriceSeriesCitationSchema,
  });

export const ReturnWindowSchema = z.enum(["1m", "6m", "1y", "5y"]);
export type ReturnWindow = z.infer<typeof ReturnWindowSchema>;

export const SmaCrossoverStateSchema = z.enum([
  /** SMA-50 above SMA-200. */
  "golden",
  /** SMA-50 below SMA-200. */
  "death",
  /** SMA-50 exactly equal to SMA-200 (rare outside synthetic data). */
  "neutral",
  /** Fewer than 200 bars of history — no SMA-200 yet. */
  "insufficient-data",
]);
export type SmaCrossoverState = z.infer<typeof SmaCrossoverStateSchema>;

/**
 * Output of the technicals agent: pure SQL computation over the DuckDB
 * `prices` table. Every stat carries a { sql, dateRange } citation.
 */
export const TechnicalsReportSchema = z.object({
  ticker: z.string().min(1),
  /** Date of the latest bar the report was computed from. */
  asOf: DateStringSchema,
  /**
   * Simple price returns (fraction, e.g. 0.12 = +12%) over trailing windows.
   * Null when the ticker's history is shorter than the window.
   */
  returns: z.record(ReturnWindowSchema, cited(z.number().nullable())),
  /** Worst peak-to-trough close-to-close decline over the full history. */
  maxDrawdown: cited(
    z.object({
      /** Fraction ≤ 0, e.g. -0.55 = a 55% decline. */
      drawdown: z.number().max(0),
      peakDate: DateStringSchema,
      peakClose: z.number(),
      troughDate: DateStringSchema,
      troughClose: z.number(),
    }),
  ),
  /** Trailing 52-week high/low range and where the latest close sits in it. */
  week52: cited(
    z.object({
      high: z.number(),
      low: z.number(),
      currentClose: z.number(),
      /** 0 = at the 52-week low, 1 = at the 52-week high. */
      positionInRange: z.number().min(0).max(1),
    }),
  ),
  /** Simple moving averages and the 50/200 crossover state. */
  sma: cited(
    z.object({
      sma50: z.number().nullable(),
      sma200: z.number().nullable(),
      crossover: SmaCrossoverStateSchema,
      /** Most recent date the 50/200 relationship flipped, if any. */
      lastCrossoverDate: DateStringSchema.nullable(),
    }),
  ),
  /** Realized volatility (30 trading-day, annualized) vs the ticker's own history. */
  volatility: cited(
    z.object({
      /** Annualized stddev of daily log returns over the last 30 bars. Null if <31 bars. */
      realized30dAnnualized: z.number().nullable(),
      /** Fraction of the ticker's own 30d-vol history at or below today's value (0..1). */
      percentileVsOwnHistory: z.number().min(0).max(1).nullable(),
    }),
  ),
});

export type TechnicalsReport = z.infer<typeof TechnicalsReportSchema>;
