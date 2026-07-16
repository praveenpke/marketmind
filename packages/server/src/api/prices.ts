/**
 * Downsampled price history for charts (`GET /api/prices/:ticker`).
 *
 * A 25-year daily series is ~6,300 bars — far more than a chart needs. Rows
 * in the requested range are split into ≤`points` equal buckets and each
 * bucket is aggregated into one candle (open = first open, high/low =
 * extremes, close = last close, volume = sum) entirely in DuckDB.
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import type { Candle, PriceHistory, PriceRange } from "@marketmind/shared";

const RANGE_INTERVAL: Record<Exclude<PriceRange, "max">, string> = {
  "1m": "1 month",
  "6m": "6 months",
  "1y": "1 year",
  "5y": "5 years",
};

export const DEFAULT_POINTS = 500;
export const MAX_POINTS = 2000;

/** Clamp the requested chart resolution to a sane window. */
export function clampPoints(raw: unknown): number {
  const n = Number(raw ?? DEFAULT_POINTS);
  if (!Number.isFinite(n)) return DEFAULT_POINTS;
  return Math.min(MAX_POINTS, Math.max(10, Math.trunc(n)));
}

/**
 * Fetch downsampled candles for a ticker (already validated/uppercased).
 * Returns `null` when the ticker has no rows in `prices`.
 */
export async function fetchPriceHistory(
  conn: DuckDBConnection,
  ticker: string,
  range: PriceRange,
  points: number,
): Promise<PriceHistory | null> {
  const rangeFilter =
    range === "max"
      ? ""
      : `AND date > (SELECT max(date) FROM prices WHERE ticker = ?) - INTERVAL '${RANGE_INTERVAL[range]}'`;
  const sql = `WITH ranked AS (
  SELECT date, open, high, low, close, volume,
         row_number() OVER (ORDER BY date) - 1 AS rn,
         count(*) OVER () AS n
  FROM prices
  WHERE ticker = ? ${rangeFilter}
)
SELECT strftime(max(date), '%Y-%m-%d') AS date,
       arg_min(open, date)             AS open,
       max(high)                       AS high,
       min(low)                        AS low,
       arg_max(close, date)            AS close,
       sum(volume)                     AS volume,
       any_value(n)                    AS n
FROM ranked
GROUP BY floor(rn * ${points}.0 / n)
ORDER BY date`;
  const params = range === "max" ? [ticker] : [ticker, ticker];
  const reader = await conn.runAndReadAll(sql, params);
  const rows = reader.getRows();
  if (rows.length === 0) return null;

  let sourceBars = 0;
  const candles: Candle[] = rows.map((row) => {
    sourceBars = Number(row[6]);
    return {
      date: String(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
    };
  });
  return { ticker, range, sourceBars, candles };
}
