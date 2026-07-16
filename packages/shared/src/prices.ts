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
