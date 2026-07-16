/**
 * MarketMind server entry point (`npm run dev:server`).
 *
 * Boots the Express API + SSE research streaming + WebSocket quote relay on
 * one HTTP server (PORT, default 5174).
 *
 * DuckDB: opens data/marketmind.duckdb through a SINGLE read-write instance —
 * DuckDB allows only one writer per file and a second instance in the same
 * process would hit the file lock, so the research graph, brief persistence
 * and the paper-trading engine all get injected connections from this one
 * instance. Note: while the server is running, separate processes (research
 * CLI, loader) cannot open the same DB file.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { DuckDBInstance } from "@duckdb/node-api";
import { DEFAULT_DB_PATH } from "./agents/technicals.js";
import { createApp } from "./api/app.js";
import { loadUniverse } from "./api/search.js";
import { createResearchGraph } from "./pipeline/graph.js";
import { PaperTradingEngine } from "./portfolio/engine.js";
import { QuoteFeed } from "./quotes/feed.js";
import { FinnhubSource } from "./quotes/finnhub.js";
import { attachQuoteRelay } from "./quotes/relay.js";
import { StooqPollingSource } from "./quotes/stooq-poll.js";
import type { QuoteSource } from "./quotes/source.js";
import { ensureBriefsTable } from "./store/briefs.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
dotenv.config({ path: path.join(repoRoot, ".env"), quiet: true });

const PORT = Number(process.env["PORT"] ?? 5174);

if (!fs.existsSync(DEFAULT_DB_PATH)) {
  console.error(`DuckDB database not found at ${DEFAULT_DB_PATH} — run "npm run load" first.`);
  process.exit(1);
}

const instance = await DuckDBInstance.create(DEFAULT_DB_PATH);
const graphConn = await instance.connect();
const apiConn = await instance.connect();
await ensureBriefsTable(apiConn);

// ONE graph instance per process — it is stateless across runs.
const graph = await createResearchGraph({ db: graphConn });

const finnhubKey = process.env["FINNHUB_API_KEY"];
const quoteSource: QuoteSource = finnhubKey
  ? new FinnhubSource(finnhubKey)
  : new StooqPollingSource();

// One refcounted feed shared by the ws relay and the paper-trading engine.
const feed = new QuoteFeed(quoteSource);
const portfolioConn = await instance.connect();
const portfolio = await PaperTradingEngine.create({ conn: portfolioConn, feed });

const app = createApp({ graph, conn: apiConn, universe: loadUniverse(), portfolio });
const server = http.createServer(app);
attachQuoteRelay(server, feed, portfolio);

server.listen(PORT, () => {
  console.log(`MarketMind server listening on http://localhost:${PORT}`);
  console.log(`  research SSE : POST /api/research/:ticker`);
  console.log(`  quote relay  : ws://localhost:${PORT}/ws/quotes (source: ${quoteSource.name})`);
  console.log(`  paper trading: POST /api/trade · GET /api/portfolio ($100k virtual account)`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    quoteSource.stop();
    server.close(() => process.exit(0));
    // tsx watch restarts fast; don't wait on lingering keep-alive sockets.
    setTimeout(() => process.exit(0), 2_000).unref();
  });
}
