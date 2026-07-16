import { z } from "zod";

/** One daily OHLCV bar as stored in the DuckDB `prices` table. */
export const PriceBarSchema = z.object({
  ticker: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD"),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number().nonnegative(),
});

export type PriceBar = z.infer<typeof PriceBarSchema>;

/** A constituent of the loader universe (see packages/server/src/data/sp500.json). */
export const ConstituentSchema = z.object({
  ticker: z.string().min(1),
  name: z.string().min(1),
});

export type Constituent = z.infer<typeof ConstituentSchema>;

/** Ticker symbol shape shared by the API and the agents (also SQL-literal safe). */
export const TickerSchema = z
  .string()
  .regex(/^[A-Za-z0-9.\-]{1,10}$/, 'expected 1-10 characters from A-Z, 0-9, "." or "-"')
  .transform((t) => t.toUpperCase());

/** Supported chart ranges for `GET /api/prices/:ticker`. */
export const PriceRangeSchema = z.enum(["1m", "6m", "1y", "5y", "max"]);
export type PriceRange = z.infer<typeof PriceRangeSchema>;

/**
 * One downsampled chart candle: consecutive daily bars aggregated into a
 * bucket (open = first open, high/low = extremes, close = last close,
 * volume = sum). `date` is the last trading day in the bucket.
 */
export const CandleSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD"),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number().nonnegative(),
});
export type Candle = z.infer<typeof CandleSchema>;

/** Response of `GET /api/prices/:ticker` — downsampled history for charts. */
export const PriceHistorySchema = z.object({
  ticker: z.string().min(1),
  range: PriceRangeSchema,
  /** Number of daily bars the candles were downsampled from. */
  sourceBars: z.number().int().nonnegative(),
  candles: z.array(CandleSchema),
});
export type PriceHistory = z.infer<typeof PriceHistorySchema>;
