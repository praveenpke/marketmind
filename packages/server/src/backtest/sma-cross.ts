/**
 * Keyless demo strategy: SMA 50/200 crossover recommendations computed from
 * REAL price history in DuckDB (no LLM, no mock data — the same golden/death
 * cross the technicals agent reports, replayed through history).
 *
 * Emits one recommendation per crossover flip after `from` (golden → bullish,
 * death → bearish), plus one "state" recommendation on the first valid trading
 * day ≥ `from` so the backtest starts in the position the signal was already
 * in. Confidence is a deterministic function of the SMA gap:
 * clamp(|sma50/sma200 − 1| × 5, 0.05, 0.95).
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import { RecommendationSchema, type Recommendation } from "@marketmind/shared";

const TICKER_RE = /^[A-Z0-9.\-]{1,10}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function gapConfidence(sma50: number, sma200: number): number {
  if (sma200 === 0) return 0.05;
  const raw = Math.abs(sma50 / sma200 - 1) * 5;
  return Math.round(Math.min(0.95, Math.max(0.05, raw)) * 100) / 100;
}

function verdictOf(sign: number): Recommendation["verdict"] {
  return sign > 0 ? "bullish" : sign < 0 ? "bearish" : "neutral";
}

/**
 * Generate SMA 50/200 crossover recommendations for one ticker from `from`
 * onward. Returns [] when the ticker has fewer than 200 bars.
 */
export async function smaCrossRecommendations(
  conn: DuckDBConnection,
  rawTicker: string,
  from: string,
): Promise<Recommendation[]> {
  const ticker = rawTicker.trim().toUpperCase();
  if (!TICKER_RE.test(ticker)) throw new Error(`Invalid ticker "${rawTicker}"`);
  if (!DATE_RE.test(from)) throw new Error(`Invalid from date "${from}" — expected YYYY-MM-DD`);

  // rn >= 200 keeps only rows where both SMAs cover full windows.
  const sql = `WITH sm AS (
  SELECT date, close,
         avg(close) OVER (ORDER BY date ROWS BETWEEN 49 PRECEDING AND CURRENT ROW) AS sma50,
         avg(close) OVER (ORDER BY date ROWS BETWEEN 199 PRECEDING AND CURRENT ROW) AS sma200,
         row_number() OVER (ORDER BY date) AS rn
  FROM prices WHERE ticker = '${ticker}'
),
valid AS (
  SELECT date, sma50, sma200, sign(sma50 - sma200) AS s,
         lag(sign(sma50 - sma200)) OVER (ORDER BY date) AS prev_s,
         row_number() OVER (ORDER BY date) AS vrn
  FROM sm WHERE rn >= 200
),
starting AS (
  SELECT strftime(date, '%Y-%m-%d') AS d, s, sma50, sma200, 'state' AS kind
  FROM valid WHERE date >= DATE '${from}' ORDER BY date LIMIT 1
),
flips AS (
  SELECT strftime(date, '%Y-%m-%d') AS d, s, sma50, sma200, 'flip' AS kind
  FROM valid
  WHERE prev_s IS NOT NULL AND s <> prev_s AND date >= DATE '${from}'
)
SELECT d, s, sma50, sma200, kind FROM starting
UNION ALL
SELECT d, s, sma50, sma200, kind FROM flips
ORDER BY d, kind`;

  const reader = await conn.runAndReadAll(sql);
  const seen = new Set<string>();
  const recs: Recommendation[] = [];
  for (const row of reader.getRows()) {
    const asOf = String(row[0]);
    if (seen.has(asOf)) continue; // starting-state day can coincide with a flip
    seen.add(asOf);
    recs.push(
      RecommendationSchema.parse({
        ticker,
        asOf,
        verdict: verdictOf(Number(row[1])),
        confidence: gapConfidence(Number(row[2]), Number(row[3])),
      }),
    );
  }
  return recs;
}
