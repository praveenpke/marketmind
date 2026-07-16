/**
 * Technicals agent — pure SQL computation over the DuckDB `prices` table.
 *
 * No LLM involved: every stat is computed by a SQL query, and every stat
 * carries a { sql, dateRange } price-series citation (the SQL embeds the
 * ticker literal so citations are copy-paste runnable against the DB).
 *
 * Stats: trailing returns (1m/6m/1y/5y), max drawdown, 52-week range +
 * position, SMA 50/200 + crossover state, and 30-day realized volatility
 * (annualized) with its percentile vs the ticker's own full history.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import {
  TechnicalsReportSchema,
  type PriceSeriesCitation,
  type ReturnWindow,
  type SmaCrossoverState,
  type TechnicalsReport,
} from "@marketmind/shared";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Default DuckDB file produced by `npm run load` (repo-root data/marketmind.duckdb). */
export const DEFAULT_DB_PATH = path.resolve(here, "../../../../data/marketmind.duckdb");

/** Strict ticker shape — also what makes embedding the literal in SQL safe. */
const TICKER_RE = /^[A-Z0-9.\-]{1,10}$/;

/** Strict date shape — what makes embedding the as-of literal in SQL safe. */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * WHERE fragment shared by every stat query. With `asOf` set, every query is
 * hard-cut to bars on or before that date — the point-in-time discipline the
 * backtest seeder relies on (a historical run must never see later prices).
 */
function pricesFilter(ticker: string, asOf: string | undefined): string {
  return `ticker = '${ticker}'${asOf ? ` AND date <= DATE '${asOf}'` : ""}`;
}

const RETURN_WINDOWS: Record<ReturnWindow, string> = {
  "1m": "1 month",
  "6m": "6 months",
  "1y": "1 year",
  "5y": "5 years",
};

/** Open the loaded market database read-only (safe alongside a running server). */
export async function openMarketDb(dbPath: string = DEFAULT_DB_PATH): Promise<DuckDBConnection> {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`DuckDB database not found at ${dbPath} — run "npm run load" first.`);
  }
  const instance = await DuckDBInstance.create(dbPath, { access_mode: "READ_ONLY" });
  return instance.connect();
}

type Row = readonly unknown[];

async function all(conn: DuckDBConnection, sql: string): Promise<Row[]> {
  const reader = await conn.runAndReadAll(sql);
  return reader.getRows();
}

function num(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  throw new Error(`expected a numeric SQL value, got ${typeof v}`);
}

function numOrNull(v: unknown): number | null {
  return v === null || v === undefined ? null : num(v);
}

function str(v: unknown): string {
  if (typeof v === "string") return v;
  throw new Error(`expected a string SQL value, got ${typeof v}`);
}

function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : str(v);
}

function citation(sql: string, start: string, end: string): PriceSeriesCitation {
  return { type: "price-series", sql, dateRange: { start, end } };
}

interface Overview {
  firstDate: string;
  lastDate: string;
  barCount: number;
}

async function fetchOverview(
  conn: DuckDBConnection,
  ticker: string,
  where: string,
): Promise<Overview> {
  const sql = `SELECT strftime(min(date), '%Y-%m-%d'), strftime(max(date), '%Y-%m-%d'), count(*)
FROM prices WHERE ${where}`;
  const row = (await all(conn, sql))[0];
  const barCount = row ? num(row[2]) : 0;
  if (!row || barCount === 0) {
    const loaded = await all(
      conn,
      "SELECT ticker FROM prices GROUP BY ticker ORDER BY ticker LIMIT 15",
    );
    const total = num((await all(conn, "SELECT count(DISTINCT ticker) FROM prices"))[0]?.[0] ?? 0);
    const sample = loaded.map((r) => str(r[0])).join(", ");
    throw new Error(
      `No price history for "${ticker}" in the prices table. Load it first: make sure it is listed in ` +
        `packages/server/src/data/sp500.json, then run "npm run load -- --subset <N>" (or --full). ` +
        (total > 0 ? `Currently loaded: ${total} tickers (first 15: ${sample}).` : "The database is empty."),
    );
  }
  return { firstDate: str(row[0]), lastDate: str(row[1]), barCount };
}

async function fetchReturn(
  conn: DuckDBConnection,
  where: string,
  window: ReturnWindow,
  overview: Overview,
): Promise<TechnicalsReport["returns"]["1m"]> {
  const sql = `WITH latest AS (
  SELECT max(date) AS end_date FROM prices WHERE ${where}
),
cur AS (
  SELECT date, close FROM prices WHERE ${where} ORDER BY date DESC LIMIT 1
),
base AS (
  SELECT date, close FROM prices, latest
  WHERE ${where} AND date <= latest.end_date - INTERVAL '${RETURN_WINDOWS[window]}'
  ORDER BY date DESC LIMIT 1
)
SELECT cur.close / base.close - 1,
       strftime(base.date, '%Y-%m-%d'),
       strftime(cur.date, '%Y-%m-%d')
FROM base, cur`;
  const row = (await all(conn, sql))[0];
  if (!row) {
    // History is shorter than the window — no base bar exists.
    return { value: null, citation: citation(sql, overview.firstDate, overview.lastDate) };
  }
  return { value: num(row[0]), citation: citation(sql, str(row[1]), str(row[2])) };
}

async function fetchMaxDrawdown(
  conn: DuckDBConnection,
  ticker: string,
  where: string,
  overview: Overview,
): Promise<TechnicalsReport["maxDrawdown"]> {
  const sql = `WITH cm AS (
  SELECT date, close, max(close) OVER (ORDER BY date) AS peak
  FROM prices WHERE ${where}
),
trough AS (
  SELECT date AS trough_date, close AS trough_close, peak, close / peak - 1 AS drawdown
  FROM cm ORDER BY drawdown, date LIMIT 1
)
SELECT trough.drawdown,
       strftime((SELECT max(date) FROM cm WHERE close = trough.peak AND date <= trough.trough_date), '%Y-%m-%d'),
       trough.peak,
       strftime(trough.trough_date, '%Y-%m-%d'),
       trough.trough_close
FROM trough`;
  const row = (await all(conn, sql))[0];
  if (!row) throw new Error(`Max-drawdown query returned no rows for "${ticker}".`);
  return {
    value: {
      drawdown: num(row[0]),
      peakDate: str(row[1]),
      peakClose: num(row[2]),
      troughDate: str(row[3]),
      troughClose: num(row[4]),
    },
    citation: citation(sql, overview.firstDate, overview.lastDate),
  };
}

async function fetchWeek52(
  conn: DuckDBConnection,
  ticker: string,
  where: string,
): Promise<TechnicalsReport["week52"]> {
  const sql = `WITH latest AS (
  SELECT max(date) AS d FROM prices WHERE ${where}
),
win AS (
  SELECT p.* FROM prices p, latest
  WHERE ${where} AND p.date > latest.d - INTERVAL '52 weeks' AND p.date <= latest.d
)
SELECT max(high), min(low), arg_max(close, date),
       strftime(min(date), '%Y-%m-%d'), strftime(max(date), '%Y-%m-%d')
FROM win`;
  const row = (await all(conn, sql))[0];
  if (!row) throw new Error(`52-week query returned no rows for "${ticker}".`);
  const high = num(row[0]);
  const low = num(row[1]);
  const currentClose = num(row[2]);
  const positionInRange = high > low ? (currentClose - low) / (high - low) : 0.5;
  return {
    value: { high, low, currentClose, positionInRange },
    citation: citation(sql, str(row[3]), str(row[4])),
  };
}

async function fetchSma(
  conn: DuckDBConnection,
  ticker: string,
  where: string,
  overview: Overview,
): Promise<TechnicalsReport["sma"]> {
  const sql = `WITH sm AS (
  SELECT date, close,
         avg(close) OVER (ORDER BY date ROWS BETWEEN 49 PRECEDING AND CURRENT ROW) AS sma50,
         avg(close) OVER (ORDER BY date ROWS BETWEEN 199 PRECEDING AND CURRENT ROW) AS sma200,
         row_number() OVER (ORDER BY date) AS rn
  FROM prices WHERE ${where}
),
valid AS (
  SELECT date, sign(sma50 - sma200) AS s FROM sm WHERE rn >= 200
),
flips AS (
  SELECT date FROM (
    SELECT date, s, lag(s) OVER (ORDER BY date) AS prev_s FROM valid
  ) WHERE prev_s IS NOT NULL AND s <> prev_s
),
last_row AS (
  SELECT date,
         CASE WHEN rn >= 50 THEN sma50 END AS sma50,
         CASE WHEN rn >= 200 THEN sma200 END AS sma200
  FROM sm ORDER BY date DESC LIMIT 1
)
SELECT last_row.sma50, last_row.sma200,
       strftime((SELECT max(date) FROM flips), '%Y-%m-%d')
FROM last_row`;
  const row = (await all(conn, sql))[0];
  if (!row) throw new Error(`SMA query returned no rows for "${ticker}".`);
  const sma50 = numOrNull(row[0]);
  const sma200 = numOrNull(row[1]);
  let crossover: SmaCrossoverState;
  if (sma50 === null || sma200 === null) crossover = "insufficient-data";
  else if (sma50 > sma200) crossover = "golden";
  else if (sma50 < sma200) crossover = "death";
  else crossover = "neutral";
  return {
    value: { sma50, sma200, crossover, lastCrossoverDate: strOrNull(row[2]) },
    citation: citation(sql, overview.firstDate, overview.lastDate),
  };
}

async function fetchVolatility(
  conn: DuckDBConnection,
  ticker: string,
  where: string,
  overview: Overview,
): Promise<TechnicalsReport["volatility"]> {
  const sql = `WITH rets AS (
  SELECT date, ln(close / lag(close) OVER (ORDER BY date)) AS r
  FROM prices WHERE ${where}
),
rolling AS (
  SELECT date,
         stddev_samp(r) OVER (ORDER BY date ROWS BETWEEN 29 PRECEDING AND CURRENT ROW) * sqrt(252) AS vol,
         count(r) OVER (ORDER BY date ROWS BETWEEN 29 PRECEDING AND CURRENT ROW) AS n
  FROM rets
),
valid AS (SELECT date, vol FROM rolling WHERE n >= 30),
cur AS (SELECT vol AS cv, date AS cd FROM valid ORDER BY date DESC LIMIT 1)
SELECT cur.cv,
       (SELECT avg(CASE WHEN valid.vol <= cur.cv THEN 1.0 ELSE 0.0 END) FROM valid),
       strftime((SELECT min(date) FROM valid), '%Y-%m-%d'),
       strftime(cur.cd, '%Y-%m-%d')
FROM cur`;
  const row = (await all(conn, sql))[0];
  if (!row) {
    // Fewer than 31 bars — no full 30-return window exists yet.
    return {
      value: { realized30dAnnualized: null, percentileVsOwnHistory: null },
      citation: citation(sql, overview.firstDate, overview.lastDate),
    };
  }
  return {
    value: { realized30dAnnualized: num(row[0]), percentileVsOwnHistory: num(row[1]) },
    citation: citation(sql, str(row[2]), str(row[3])),
  };
}

/**
 * Compute the full technicals report for a ticker. Throws with a clear
 * loading hint if the ticker has no rows in `prices`.
 *
 * `asOf` (YYYY-MM-DD) hard-cuts every query to bars on or before that date —
 * the point-in-time mode used by the backtest seeder. Omitted = full history.
 */
export async function computeTechnicals(
  conn: DuckDBConnection,
  rawTicker: string,
  asOf?: string,
): Promise<TechnicalsReport> {
  const ticker = rawTicker.trim().toUpperCase();
  if (!TICKER_RE.test(ticker)) {
    throw new Error(
      `Invalid ticker "${rawTicker}" — expected 1-10 characters from A-Z, 0-9, "." or "-".`,
    );
  }
  if (asOf !== undefined && !DATE_RE.test(asOf)) {
    throw new Error(`Invalid as-of date "${asOf}" — expected YYYY-MM-DD.`);
  }

  const where = pricesFilter(ticker, asOf);
  const overview = await fetchOverview(conn, ticker, where);

  const [ret1m, ret6m, ret1y, ret5y, maxDrawdown, week52, sma, volatility] = await Promise.all([
    fetchReturn(conn, where, "1m", overview),
    fetchReturn(conn, where, "6m", overview),
    fetchReturn(conn, where, "1y", overview),
    fetchReturn(conn, where, "5y", overview),
    fetchMaxDrawdown(conn, ticker, where, overview),
    fetchWeek52(conn, ticker, where),
    fetchSma(conn, ticker, where, overview),
    fetchVolatility(conn, ticker, where, overview),
  ]);

  return TechnicalsReportSchema.parse({
    ticker,
    asOf: overview.lastDate,
    returns: { "1m": ret1m, "6m": ret6m, "1y": ret1y, "5y": ret5y },
    maxDrawdown,
    week52,
    sma,
    volatility,
  });
}
