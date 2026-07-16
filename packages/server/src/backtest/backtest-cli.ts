/**
 * Keyless backtest CLI.
 *
 * Usage:
 *   npm run backtest -- --strategy sma-cross [--tickers AAPL,MSFT] [--from 2016-01-01]
 *   npm run backtest -- --strategy briefs
 *
 * "sma-cross" needs no keys: recommendations are real SMA 50/200 crossover
 * signals computed from the loaded price history (not mock — computed).
 * "briefs" replays stored agent recommendations (seed with backtest:seed).
 *
 * Opens its own DuckDBInstance (separate process) read-write so SPY can be
 * loaded on demand — stop the dev server first (DuckDB single-writer lock).
 */
import fs from "node:fs";
import { DuckDBInstance } from "@duckdb/node-api";
import { BacktestStrategySchema, type BacktestMetrics } from "@marketmind/shared";
import { DEFAULT_DB_PATH } from "../agents/technicals.js";
import { BacktestError, DEFAULT_FROM, DEFAULT_SMA_TICKERS, runStrategyBacktest } from "./service.js";

interface CliArgs {
  strategy: string;
  tickers: string[] | undefined;
  from: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { strategy: "sma-cross", tickers: undefined, from: DEFAULT_FROM };
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1];
    if (argv[i] === "--strategy" && next) args.strategy = next;
    if (argv[i] === "--tickers" && next) args.tickers = next.split(",").map((t) => t.trim());
    if (argv[i] === "--from" && next) args.from = next;
  }
  return args;
}

const pct = (v: number): string => `${(v * 100).toFixed(2)}%`;
const fmt = (m: BacktestMetrics): string =>
  `total return ${pct(m.totalReturn)} · max drawdown ${pct(m.maxDrawdown)} · ` +
  `sharpe ${m.sharpe !== null ? m.sharpe.toFixed(2) : "n/a"} · ` +
  `win rate ${m.winRate !== null ? pct(m.winRate) : "n/a"} (${m.trades} trades)`;

const args = parseArgs(process.argv.slice(2));
const strategy = BacktestStrategySchema.safeParse(args.strategy);
if (!strategy.success) {
  console.error(`Unknown strategy "${args.strategy}" — expected "sma-cross" or "briefs".`);
  process.exit(1);
}
if (!fs.existsSync(DEFAULT_DB_PATH)) {
  console.error(`DuckDB database not found at ${DEFAULT_DB_PATH} — run "npm run load" first.`);
  process.exit(1);
}

try {
  const instance = await DuckDBInstance.create(DEFAULT_DB_PATH);
  const conn = await instance.connect();
  const result = await runStrategyBacktest(conn, {
    strategy: strategy.data,
    ...(args.tickers !== undefined ? { tickers: args.tickers } : {}),
    from: args.from,
  });

  const line = "=".repeat(72);
  console.log(`\n${line}\nBACKTEST — strategy "${result.strategy}"\n${line}`);
  console.log(`Universe : ${result.tickers.join(", ")}`);
  console.log(`Window   : ${result.from} → ${result.to} (${result.tradingDays} trading days)`);
  console.log(`Signals  : ${result.recommendationCount} recommendations replayed`);
  console.log(`Rule     : ${result.rule}\n`);
  console.log(`STRATEGY : ${fmt(result.metrics.strategy)}`);
  console.log(`SPY B&H  : ${fmt(result.metrics.baseline)}\n`);
  const first = result.curve[0];
  const last = result.curve[result.curve.length - 1];
  if (first && last) {
    console.log(
      `Equity   : ${first.date} strategy ${first.strategy.toFixed(2)} / spy ${first.baseline.toFixed(2)}` +
        ` → ${last.date} strategy ${last.strategy.toFixed(2)} / spy ${last.baseline.toFixed(2)}` +
        ` (${result.curve.length} curve points)`,
    );
  }
  conn.closeSync();
  instance.closeSync();
} catch (error) {
  if (error instanceof BacktestError) console.error(`\n${error.message}`);
  else console.error(`\nBacktest failed: ${error instanceof Error ? error.message : String(error)}`);
  console.error(
    args.tickers === undefined && strategy.data === "sma-cross"
      ? `(default universe: ${DEFAULT_SMA_TICKERS.join(", ")} — override with --tickers)`
      : "",
  );
  process.exit(1);
}
