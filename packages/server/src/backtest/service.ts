/**
 * Backtest service — composes the pure engine with DuckDB data access:
 *   - ensures SPY (the buy-and-hold baseline) is loaded, on demand
 *   - "sma-cross": deterministic rule-based recommendations (keyless demo)
 *   - "briefs":    replays stored agent recommendations from the briefs table
 *                  (populated by live research runs and `npm run backtest:seed`)
 *
 * Runs against an injected connection (the API hands in a connection off the
 * process's single DuckDBInstance; the CLI opens its own instance because it
 * is a separate process).
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import {
  BacktestResultSchema,
  RecommendationSchema,
  type BacktestResult,
  type BacktestStrategy,
  type Recommendation,
} from "@marketmind/shared";
import { ensureTickerLoaded } from "../data/ensure.js";
import { downsampleCurve, POSITION_RULE, runBacktest, type DailyClose } from "./engine.js";
import { smaCrossRecommendations } from "./sma-cross.js";

export const BASELINE_TICKER = "SPY";
export const DEFAULT_FROM = "2016-01-01";
export const DEFAULT_SMA_TICKERS = ["AAPL", "MSFT", "NVDA", "GOOGL", "AMZN"];

const TICKER_RE = /^[A-Z0-9.\-]{1,10}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Client-input problems (unknown strategy, no data) → HTTP 4xx in the API. */
export class BacktestError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
    this.name = "BacktestError";
  }
}

export interface BacktestRequest {
  strategy: BacktestStrategy;
  /** sma-cross only; briefs derives its tickers from the stored rows. */
  tickers?: string[];
  from?: string;
}

async function fetchCloses(
  conn: DuckDBConnection,
  ticker: string,
  from: string,
): Promise<DailyClose[]> {
  const reader = await conn.runAndReadAll(
    `SELECT strftime(date, '%Y-%m-%d'), close FROM prices
     WHERE ticker = ? AND date >= CAST(? AS DATE) ORDER BY date`,
    [ticker, from],
  );
  return reader.getRows().map((row) => ({ date: String(row[0]), close: Number(row[1]) }));
}

/** Stored briefs → recommendation rows (latest brief wins per ticker+date). */
async function briefRecommendations(conn: DuckDBConnection): Promise<Recommendation[]> {
  const reader = await conn.runAndReadAll(
    `SELECT ticker, strftime(as_of, '%Y-%m-%d'), verdict, confidence
     FROM (
       SELECT *, row_number() OVER (PARTITION BY ticker, as_of ORDER BY id DESC) AS rn
       FROM briefs
     ) WHERE rn = 1
     ORDER BY as_of, ticker`,
  );
  return reader.getRows().map((row) =>
    RecommendationSchema.parse({
      ticker: String(row[0]),
      asOf: String(row[1]),
      verdict: String(row[2]),
      confidence: Number(row[3]),
    }),
  );
}

export async function runStrategyBacktest(
  conn: DuckDBConnection,
  request: BacktestRequest,
): Promise<BacktestResult> {
  const from = request.from ?? DEFAULT_FROM;
  if (!DATE_RE.test(from)) {
    throw new BacktestError(`Invalid from date "${from}" — expected YYYY-MM-DD`);
  }

  let recommendations: Recommendation[];
  if (request.strategy === "sma-cross") {
    const tickers = request.tickers?.length ? request.tickers : DEFAULT_SMA_TICKERS;
    for (const t of tickers) {
      if (!TICKER_RE.test(t)) throw new BacktestError(`Invalid ticker "${t}"`);
    }
    await Promise.all(tickers.map((t) => ensureTickerLoaded(conn, t)));
    recommendations = (
      await Promise.all(tickers.map((t) => smaCrossRecommendations(conn, t, from)))
    ).flat();
    if (recommendations.length === 0) {
      throw new BacktestError(
        `No SMA crossover signals for ${tickers.join(", ")} since ${from} — ` +
          `tickers need at least 200 daily bars (run "npm run load").`,
        404,
      );
    }
  } else {
    recommendations = await briefRecommendations(conn);
    if (recommendations.length === 0) {
      throw new BacktestError(
        'No stored agent recommendations to replay — run research from the dashboard, or seed ' +
          'point-in-time history with "npm run backtest:seed" (requires ANTHROPIC_API_KEY).',
        404,
      );
    }
    await Promise.all(
      [...new Set(recommendations.map((r) => r.ticker))].map((t) => ensureTickerLoaded(conn, t)),
    );
  }

  // Baseline must be loaded (on demand) and must cover the window.
  await ensureTickerLoaded(conn, BASELINE_TICKER);
  const earliestRec = recommendations.reduce(
    (min, r) => (r.asOf < min ? r.asOf : min),
    recommendations[0]!.asOf,
  );
  const windowStart = earliestRec < from ? earliestRec : from;
  const baseline = await fetchCloses(conn, BASELINE_TICKER, windowStart);
  if (baseline.length < 2) {
    throw new BacktestError(`Baseline ${BASELINE_TICKER} has no price history after ${windowStart}.`, 404);
  }

  const tickers = [...new Set(recommendations.map((r) => r.ticker))].sort();
  const series = new Map<string, DailyClose[]>();
  for (const ticker of tickers) series.set(ticker, await fetchCloses(conn, ticker, windowStart));

  const result = runBacktest({ recommendations, series, baseline });
  return BacktestResultSchema.parse({
    strategy: request.strategy,
    tickers,
    from: result.from,
    to: result.to,
    tradingDays: result.tradingDays,
    recommendationCount: recommendations.length,
    rule: POSITION_RULE,
    curve: downsampleCurve(result.curve),
    metrics: { strategy: result.strategy, baseline: result.baseline },
  });
}
