/**
 * Backtest seeder — runs the FULL research pipeline as-of past dates with
 * point-in-time discipline, storing the resulting briefs so the "briefs"
 * backtest strategy has real agent recommendations to replay.
 *
 * Usage:
 *   npm run backtest:seed -- [--tickers AAPL,MSFT] [--dates 2024-09-30,2025-03-31]
 *   (defaults: AAPL,MSFT × the last four quarter boundaries)
 *
 * Point-in-time guarantees per as-of date D (no lookahead):
 *   - technicals: every SQL stat is hard-cut to bars with date ≤ D
 *   - fundamentals: only SEC filings/XBRL facts FILED on or before D
 *   - news: SKIPPED — Google News RSS has no historical archive, and feeding
 *     today's headlines into a historical run would be lookahead. Documented
 *     honestly; historical briefs are fundamentals+technicals only.
 *
 * Requires ANTHROPIC_API_KEY (the debate + synthesis nodes are LLM calls).
 * Without it this script prints setup instructions and exits 1.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { DuckDBInstance } from "@duckdb/node-api";
import { DEFAULT_DB_PATH } from "../agents/technicals.js";
import { createResearchGraph, runResearch } from "../pipeline/graph.js";
import { ensureBriefsTable, insertBrief } from "../store/briefs.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
dotenv.config({ path: path.join(repoRoot, ".env"), quiet: true });

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function defaultDates(): string[] {
  // The last four quarter boundaries before today — spaced enough for filings
  // and technicals to genuinely differ between runs.
  const out: string[] = [];
  const now = new Date();
  for (let q = 1; q <= 4; q++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3 * q, 1));
    out.push(d.toISOString().slice(0, 10));
  }
  return out.reverse();
}

function parseList(argv: string[], flag: string): string[] | null {
  const i = argv.indexOf(flag);
  const value = i >= 0 ? argv[i + 1] : undefined;
  return value ? value.split(",").map((s) => s.trim()) : null;
}

if (!process.env["ANTHROPIC_API_KEY"]) {
  console.error(
    [
      "ANTHROPIC_API_KEY missing — the backtest seeder runs the full research",
      "pipeline (debate + synthesis are Claude calls), so it needs a key.",
      "",
      "To seed historical recommendations:",
      "  1. Get an API key at https://console.anthropic.com/settings/keys",
      "  2. Add to the repo-root .env file:  ANTHROPIC_API_KEY=sk-ant-...",
      "  3. Re-run:  npm run backtest:seed",
      "",
      'Keyless alternative: "npm run backtest -- --strategy sma-cross" replays',
      "deterministic SMA 50/200 crossover signals computed from real price",
      "history — no key required.",
    ].join("\n"),
  );
  process.exit(1);
}

const argv = process.argv.slice(2);
const tickers = parseList(argv, "--tickers") ?? ["AAPL", "MSFT"];
const dates = parseList(argv, "--dates") ?? defaultDates();
const today = new Date().toISOString().slice(0, 10);
for (const date of dates) {
  if (!DATE_RE.test(date)) {
    console.error(`Invalid date "${date}" — expected YYYY-MM-DD.`);
    process.exit(1);
  }
  if (date >= today) {
    console.error(`As-of date ${date} is not in the past — seeding is for historical dates.`);
    process.exit(1);
  }
}

if (!fs.existsSync(DEFAULT_DB_PATH)) {
  console.error(`DuckDB database not found at ${DEFAULT_DB_PATH} — run "npm run load" first.`);
  process.exit(1);
}

// Own instance (separate process): stop the dev server first (single writer).
const instance = await DuckDBInstance.create(DEFAULT_DB_PATH);
const conn = await instance.connect();
await ensureBriefsTable(conn);
const graph = await createResearchGraph({ db: conn });

console.log(
  `Seeding ${tickers.length} ticker(s) × ${dates.length} as-of date(s) — ` +
    `news is skipped for historical runs (no archive; avoids lookahead).`,
);

let stored = 0;
let failed = 0;
for (const ticker of tickers) {
  for (const asOf of dates) {
    const label = `${ticker} as-of ${asOf}`;
    try {
      console.log(`\n[seed] ${label} — running point-in-time pipeline…`);
      const state = await runResearch(graph, { ticker, asOf });
      if (!state.brief) throw new Error("pipeline finished without an accepted brief");
      const id = await insertBrief(conn, { brief: state.brief, evidence: state.evidence, asOf });
      stored++;
      console.log(
        `[seed] ${label} → brief #${id}: ${state.brief.verdict.label} ` +
          `(confidence ${state.brief.verdict.confidence}, ${state.evidence.length} evidence items)`,
      );
    } catch (error) {
      failed++;
      console.error(`[seed] ${label} FAILED: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

console.log(`\nSeeded ${stored} brief(s), ${failed} failure(s).`);
console.log('Replay them with: npm run backtest -- --strategy briefs');
conn.closeSync();
instance.closeSync();
process.exit(failed > 0 && stored === 0 ? 1 : 0);
