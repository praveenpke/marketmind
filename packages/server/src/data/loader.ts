/**
 * MarketMind price-history loader.
 *
 * Downloads daily OHLCV history for the S&P 500 universe into data/raw/ staging
 * CSVs, then ingests them into DuckDB (data/marketmind.duckdb, table `prices`).
 *
 * Usage:
 *   npm run load                    # subset mode, 50 largest caps (default)
 *   npm run load -- --subset 100    # subset mode, N largest caps
 *   npm run load -- --full          # all constituents + index ETFs (SPY QQQ DIA IWM)
 *
 * Universe: packages/server/src/data/sp500.json — a static S&P 500 constituent
 * snapshot (ticker + name) generated from the public "datasets/s-and-p-500-companies"
 * dataset (https://github.com/datasets/s-and-p-500-companies, itself derived from
 * the Wikipedia "List of S&P 500 companies" page), fetched 2026-07-16 and ordered
 * approximately largest-market-cap-first so `--subset N` takes the N largest caps.
 *
 * Sources: Stooq daily CSV first; if Stooq denies the whole source (IP-level
 * "Access denied" or daily hit limit), automatically falls back to the keyless
 * Yahoo Finance chart API. See sources.ts. Real data only, zero keys required.
 *
 * Idempotent: tickers already recorded in the `load_log` table are skipped, so
 * re-running resumes where the last run stopped.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import type { Constituent } from "@marketmind/shared";
import { StooqSource, YahooSource, type DailyBar, type DailyHistorySource } from "./sources.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const dataDir = path.join(repoRoot, "data");
const rawDir = path.join(dataDir, "raw");
const dbPath = path.join(dataDir, "marketmind.duckdb");

const THROTTLE_MS = 300; // be polite to keyless endpoints
const MAX_RETRIES = 3;
const INDEX_ETFS: Constituent[] = [
  { ticker: "SPY", name: "SPDR S&P 500 ETF Trust" },
  { ticker: "QQQ", name: "Invesco QQQ Trust" },
  { ticker: "DIA", name: "SPDR Dow Jones Industrial Average ETF" },
  { ticker: "IWM", name: "iShares Russell 2000 ETF" },
];

interface CliOptions {
  mode: "subset" | "full";
  subsetSize: number;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { mode: "subset", subsetSize: 50 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--full") {
      opts.mode = "full";
    } else if (arg === "--subset") {
      opts.mode = "subset";
      const n = Number(argv[i + 1]);
      if (Number.isInteger(n) && n > 0) {
        opts.subsetSize = n;
        i++;
      }
    }
  }
  return opts;
}

function loadUniverse(mode: CliOptions["mode"], subsetSize: number): Constituent[] {
  const raw = fs.readFileSync(path.join(here, "sp500.json"), "utf8");
  const constituents = JSON.parse(raw) as Constituent[];
  if (mode === "subset") return constituents.slice(0, subsetSize);
  return [...constituents, ...INDEX_ETFS];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const backoff = 500 * 2 ** attempt;
      console.warn(`  retry ${attempt + 1}/${MAX_RETRIES} for ${label} in ${backoff}ms: ${String(error)}`);
      await sleep(backoff);
    }
  }
  throw lastError;
}

/** Write normalized staging CSV (uniform shape regardless of source quirks). */
function writeStagingCsv(ticker: string, bars: DailyBar[]): string {
  const file = path.join(rawDir, `${ticker.replace(/\./g, "-")}.csv`);
  const lines = ["date,open,high,low,close,volume"];
  for (const b of bars) {
    lines.push(`${b.date},${b.open},${b.high},${b.low},${b.close},${b.volume}`);
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

async function initDb(conn: DuckDBConnection): Promise<void> {
  await conn.run(`
    CREATE TABLE IF NOT EXISTS prices (
      ticker VARCHAR NOT NULL,
      date   DATE    NOT NULL,
      open   DOUBLE  NOT NULL,
      high   DOUBLE  NOT NULL,
      low    DOUBLE  NOT NULL,
      close  DOUBLE  NOT NULL,
      volume BIGINT  NOT NULL
    );
  `);
  await conn.run(`
    CREATE TABLE IF NOT EXISTS load_log (
      ticker    VARCHAR PRIMARY KEY,
      source    VARCHAR NOT NULL,
      row_count BIGINT  NOT NULL,
      loaded_at TIMESTAMP NOT NULL DEFAULT current_timestamp
    );
  `);
}

async function alreadyLoaded(conn: DuckDBConnection): Promise<Set<string>> {
  const reader = await conn.runAndReadAll("SELECT ticker FROM load_log");
  return new Set(reader.getRows().map((row) => String(row[0])));
}

async function ingest(conn: DuckDBConnection, ticker: string, csvFile: string): Promise<number> {
  const csvPath = csvFile.replace(/\\/g, "/");
  await conn.run("DELETE FROM prices WHERE ticker = ?", [ticker]);
  await conn.run(
    `INSERT INTO prices
     SELECT ? AS ticker, date, open, high, low, close, volume
     FROM read_csv(?, header = true, columns = {
       'date': 'DATE', 'open': 'DOUBLE', 'high': 'DOUBLE',
       'low': 'DOUBLE', 'close': 'DOUBLE', 'volume': 'BIGINT'
     })`,
    [ticker, csvPath],
  );
  const reader = await conn.runAndReadAll("SELECT count(*) FROM prices WHERE ticker = ?", [ticker]);
  return Number(reader.getRows()[0]?.[0] ?? 0);
}

async function logLoad(
  conn: DuckDBConnection,
  ticker: string,
  source: string,
  rowCount: number,
): Promise<void> {
  await conn.run(
    "INSERT OR REPLACE INTO load_log (ticker, source, row_count, loaded_at) VALUES (?, ?, ?, current_timestamp)",
    [ticker, source, rowCount],
  );
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const universe = loadUniverse(opts.mode, opts.subsetSize);
  console.log(
    `MarketMind loader — mode=${opts.mode}${opts.mode === "subset" ? ` (${opts.subsetSize} largest caps)` : ""}, universe=${universe.length} tickers`,
  );

  fs.mkdirSync(rawDir, { recursive: true });
  const instance = await DuckDBInstance.create(dbPath);
  const conn = await instance.connect();
  await initDb(conn);

  const done = await alreadyLoaded(conn);
  const sources: DailyHistorySource[] = [new StooqSource(), new YahooSource()];
  let sourceIndex = 0;
  let loaded = 0;
  let skipped = 0;
  let empty = 0;

  for (let i = 0; i < universe.length; i++) {
    const constituent = universe[i];
    if (!constituent) continue;
    const { ticker } = constituent;
    const progress = `[${i + 1}/${universe.length}]`;

    if (done.has(ticker)) {
      skipped++;
      continue;
    }

    let rowCount = 0;
    let usedSource = "none";
    while (sourceIndex < sources.length) {
      const source = sources[sourceIndex];
      if (!source) break;
      const result = await withRetry(`${source.name}:${ticker}`, () => source.fetchDaily(ticker));

      if (result.kind === "source-denied") {
        console.warn(
          `${progress} ${ticker}: source "${source.name}" denied (${result.reason}) — switching to next source`,
        );
        sourceIndex++;
        continue;
      }
      usedSource = source.name;
      if (result.kind === "ok") {
        const csvFile = writeStagingCsv(ticker, result.bars);
        rowCount = await ingest(conn, ticker, csvFile);
      }
      break;
    }

    if (usedSource === "none") {
      throw new Error("All data sources denied access — cannot continue.");
    }

    await logLoad(conn, ticker, usedSource, rowCount);
    if (rowCount > 0) {
      loaded++;
      console.log(`${progress} ${ticker}: ${rowCount} rows (${usedSource})`);
    } else {
      empty++;
      console.log(`${progress} ${ticker}: no data (${usedSource}) — skipped`);
    }
    await sleep(THROTTLE_MS);
  }

  const reader = await conn.runAndReadAll("SELECT count(*) FROM prices");
  const totalRows = Number(reader.getRows()[0]?.[0] ?? 0);
  console.log("");
  console.log(`Loaded ${loaded} tickers (${skipped} already loaded, ${empty} without data).`);
  console.log(`TOTAL ROWS IN prices: ${totalRows.toLocaleString("en-US")}`);
  if (opts.mode === "full" && totalRows < 5_000_000) {
    console.warn(
      "Warning: full mode target is >5,000,000 rows — extend the universe or use a deeper source.",
    );
  }
  conn.closeSync();
  instance.closeSync();
}

main().catch((error) => {
  console.error("Loader failed:", error);
  process.exit(1);
});
