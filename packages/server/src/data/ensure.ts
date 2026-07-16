/**
 * Single-ticker on-demand loading into the DuckDB `prices` table.
 *
 * The bulk loader (loader.ts) is a script over the whole universe; this module
 * lets runtime code (the backtester needs SPY for its buy-and-hold baseline)
 * pull one missing ticker through the same real-data source chain
 * (Stooq → Yahoo fallback) using an ALREADY-OPEN connection — never a second
 * DuckDBInstance.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DuckDBConnection } from "@duckdb/node-api";
import { StooqSource, YahooSource, type DailyBar, type DailyHistorySource } from "./sources.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const rawDir = path.resolve(here, "../../../../data/raw");

const TICKER_RE = /^[A-Z0-9.\-]{1,10}$/;

async function ensureTables(conn: DuckDBConnection): Promise<void> {
  await conn.run(`
    CREATE TABLE IF NOT EXISTS prices (
      ticker VARCHAR NOT NULL, date DATE NOT NULL,
      open DOUBLE NOT NULL, high DOUBLE NOT NULL, low DOUBLE NOT NULL,
      close DOUBLE NOT NULL, volume BIGINT NOT NULL
    );
  `);
  await conn.run(`
    CREATE TABLE IF NOT EXISTS load_log (
      ticker VARCHAR PRIMARY KEY, source VARCHAR NOT NULL,
      row_count BIGINT NOT NULL, loaded_at TIMESTAMP NOT NULL DEFAULT current_timestamp
    );
  `);
}

/** Same normalized staging-CSV → read_csv ingestion path as the bulk loader. */
async function ingestBars(
  conn: DuckDBConnection,
  ticker: string,
  bars: DailyBar[],
): Promise<number> {
  fs.mkdirSync(rawDir, { recursive: true });
  const file = path.join(rawDir, `${ticker.replace(/\./g, "-")}.csv`);
  const lines = ["date,open,high,low,close,volume"];
  for (const b of bars) lines.push(`${b.date},${b.open},${b.high},${b.low},${b.close},${b.volume}`);
  fs.writeFileSync(file, `${lines.join("\n")}\n`);

  await conn.run("DELETE FROM prices WHERE ticker = ?", [ticker]);
  await conn.run(
    `INSERT INTO prices
     SELECT ? AS ticker, date, open, high, low, close, volume
     FROM read_csv(?, header = true, columns = {
       'date': 'DATE', 'open': 'DOUBLE', 'high': 'DOUBLE',
       'low': 'DOUBLE', 'close': 'DOUBLE', 'volume': 'BIGINT'
     })`,
    [ticker, file.replace(/\\/g, "/")],
  );
  const reader = await conn.runAndReadAll("SELECT count(*) FROM prices WHERE ticker = ?", [ticker]);
  return Number(reader.getRows()[0]?.[0] ?? 0);
}

/**
 * Make sure `ticker` has price history in `prices`; if absent, download its
 * full daily history live (Stooq, then Yahoo) and ingest it. Returns the row
 * count now present. Throws when every source fails — no mock fallback.
 */
export async function ensureTickerLoaded(conn: DuckDBConnection, rawTicker: string): Promise<number> {
  const ticker = rawTicker.trim().toUpperCase();
  if (!TICKER_RE.test(ticker)) {
    throw new Error(`Invalid ticker "${rawTicker}" — expected 1-10 characters from A-Z, 0-9, "." or "-".`);
  }
  await ensureTables(conn);

  const existing = await conn.runAndReadAll("SELECT count(*) FROM prices WHERE ticker = ?", [ticker]);
  const count = Number(existing.getRows()[0]?.[0] ?? 0);
  if (count > 0) return count;

  console.log(`[ensure] ${ticker} not in prices — downloading full daily history…`);
  const sources: DailyHistorySource[] = [new StooqSource(), new YahooSource()];
  const failures: string[] = [];
  for (const source of sources) {
    // Mirror the bulk loader's resilience: a thrown network error ("fetch
    // failed") should fail over to the next source, not abort the request.
    let result: Awaited<ReturnType<DailyHistorySource["fetchDaily"]>> | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        result = await source.fetchDaily(ticker);
        break;
      } catch (error) {
        if (attempt === 2) failures.push(`${source.name}: ${String(error)}`);
        else await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
    if (!result) continue;
    if (result.kind === "source-denied") {
      failures.push(`${source.name}: ${result.reason}`);
      continue;
    }
    if (result.kind === "empty") {
      failures.push(`${source.name}: no data`);
      continue;
    }
    const rows = await ingestBars(conn, ticker, result.bars);
    await conn.run(
      "INSERT OR REPLACE INTO load_log (ticker, source, row_count, loaded_at) VALUES (?, ?, ?, current_timestamp)",
      [ticker, source.name, rows],
    );
    console.log(`[ensure] ${ticker}: ${rows} rows ingested (${source.name})`);
    return rows;
  }
  throw new Error(`Could not load price history for ${ticker}: ${failures.join("; ")}`);
}
