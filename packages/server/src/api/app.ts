/**
 * MarketMind Express app.
 *
 * Routes:
 *   POST /api/research/:ticker  — run the LangGraph pipeline, streaming SSE
 *                                 progress (see api/sse.ts for the protocol);
 *                                 accepted briefs are persisted to DuckDB.
 *   GET  /api/prices/:ticker    — downsampled OHLCV history for charts.
 *   GET  /api/tickers?q=        — ticker search over the S&P 500 universe.
 *   GET  /api/briefs            — latest stored briefs (?ticker=&limit=).
 *   GET  /api/backtest          — replay recommendations vs buy-and-hold SPY
 *                                 (?strategy=sma-cross|briefs&tickers=&from=).
 *   POST /api/trade             — paper-trading market order at the latest
 *                                 live quote (400 on overspend/oversell).
 *   GET  /api/portfolio         — account snapshot + recent fills.
 *   GET  /api/health            — liveness probe.
 *
 * The WebSocket quote relay lives on the same HTTP server at /ws/quotes
 * (attached in index.ts, see quotes/relay.ts).
 */
import cors from "cors";
import express, { type Express, type Request, type Response } from "express";
import type { DuckDBConnection } from "@duckdb/node-api";
import {
  BacktestStrategySchema,
  PriceRangeSchema,
  TickerSchema,
  TradeRequestSchema,
  type Constituent,
  type ResearchBriefEvent,
} from "@marketmind/shared";
import { BacktestError, runStrategyBacktest } from "../backtest/service.js";
import { streamResearch, type ResearchGraph, type ResearchInput } from "../pipeline/graph.js";
import { TradeError, type PaperTradingEngine } from "../portfolio/engine.js";
import { insertBrief, latestBriefs } from "../store/briefs.js";
import { clampPoints, fetchPriceHistory } from "./prices.js";
import { searchTickers } from "./search.js";
import { formatSseFrame, ResearchSseSession } from "./sse.js";

export interface AppDeps {
  /** ONE compiled research graph per process (stateless across runs). */
  graph: ResearchGraph;
  /** Read-write DuckDB connection: price reads + brief persistence. */
  conn: DuckDBConnection;
  /** Searchable ticker universe (sp500.json). */
  universe: Constituent[];
  /** Paper-trading engine (fills at the latest live quote, persists to DuckDB). */
  portfolio: PaperTradingEngine;
}

/** Parse and validate a :ticker route param, or answer 400 and return null. */
function tickerParam(req: Request, res: Response): string | null {
  const parsed = TickerSchema.safeParse(req.params["ticker"]);
  if (!parsed.success) {
    res.status(400).json({ error: `Invalid ticker "${req.params["ticker"]}"` });
    return null;
  }
  return parsed.data;
}

export function createApp({ graph, conn, universe, portfolio }: AppDeps): Express {
  const app = express();
  app.use(cors());
  app.use(express.json());

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", service: "marketmind-server" });
  });

  app.get("/api/tickers", (req, res) => {
    const q = typeof req.query["q"] === "string" ? req.query["q"] : "";
    res.json({ query: q, results: searchTickers(universe, q) });
  });

  app.get("/api/prices/:ticker", async (req, res) => {
    const ticker = tickerParam(req, res);
    if (!ticker) return;
    const range = PriceRangeSchema.safeParse(req.query["range"] ?? "1y");
    if (!range.success) {
      res.status(400).json({ error: `Invalid range — expected one of 1m, 6m, 1y, 5y, max` });
      return;
    }
    const history = await fetchPriceHistory(conn, ticker, range.data, clampPoints(req.query["points"]));
    if (!history) {
      res.status(404).json({ error: `No price history for "${ticker}" — run "npm run load".` });
      return;
    }
    res.json(history);
  });

  app.get("/api/briefs", async (req, res) => {
    const rawTicker = req.query["ticker"];
    let ticker: string | undefined;
    if (typeof rawTicker === "string" && rawTicker !== "") {
      const parsed = TickerSchema.safeParse(rawTicker);
      if (!parsed.success) {
        res.status(400).json({ error: `Invalid ticker "${rawTicker}"` });
        return;
      }
      ticker = parsed.data;
    }
    const limit = Number(req.query["limit"] ?? 20);
    res.json(await latestBriefs(conn, { ...(ticker ? { ticker } : {}), limit }));
  });

  app.get("/api/backtest", async (req, res) => {
    const strategy = BacktestStrategySchema.safeParse(req.query["strategy"] ?? "sma-cross");
    if (!strategy.success) {
      res.status(400).json({ error: `Invalid strategy — expected "sma-cross" or "briefs"` });
      return;
    }
    let tickers: string[] | undefined;
    const rawTickers = req.query["tickers"];
    if (typeof rawTickers === "string" && rawTickers !== "") {
      tickers = [];
      for (const raw of rawTickers.split(",")) {
        const parsed = TickerSchema.safeParse(raw.trim());
        if (!parsed.success) {
          res.status(400).json({ error: `Invalid ticker "${raw.trim()}"` });
          return;
        }
        tickers.push(parsed.data);
      }
    }
    const from = typeof req.query["from"] === "string" ? req.query["from"] : undefined;
    try {
      const result = await runStrategyBacktest(conn, {
        strategy: strategy.data,
        ...(tickers !== undefined ? { tickers } : {}),
        ...(from !== undefined ? { from } : {}),
      });
      res.json(result);
    } catch (error) {
      if (error instanceof BacktestError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      console.error("[backtest] failed:", error);
      res.status(500).json({ error: "backtest failed — see server logs" });
    }
  });

  app.get("/api/portfolio", async (_req, res) => {
    res.json({ portfolio: portfolio.snapshot(), trades: await portfolio.trades(50) });
  });

  app.post("/api/trade", async (req, res) => {
    const parsed = TradeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: `Invalid trade — expected { ticker, side: "buy" | "sell", quantity: positive integer }: ${parsed.error.issues
          .map((i) => `${i.path.join(".")} ${i.message}`)
          .join("; ")}`,
      });
      return;
    }
    try {
      const result = await portfolio.trade(parsed.data);
      console.log(
        `[trade] ${result.trade.side} ${result.trade.quantity} ${result.trade.ticker} @ ${result.trade.price.toFixed(2)} ` +
          `(cash $${result.portfolio.cash.toFixed(2)}, equity $${result.portfolio.equity.toFixed(2)})`,
      );
      res.json(result);
    } catch (error) {
      if (error instanceof TradeError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      console.error("[trade] failed:", error);
      res.status(500).json({ error: "trade failed — see server logs" });
    }
  });

  app.post("/api/research/:ticker", async (req, res) => {
    const ticker = tickerParam(req, res);
    if (!ticker) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const question = typeof body["question"] === "string" ? body["question"] : undefined;
    const input: ResearchInput = { ticker, ...(question !== undefined ? { question } : {}) };

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.flushHeaders();

    let clientGone = false;
    res.on("close", () => {
      clientGone = true;
    });

    const session = new ResearchSseSession();
    const write = (frames: ReturnType<ResearchSseSession["handle"]>): void => {
      for (const frame of frames) res.write(formatSseFrame(frame));
    };

    write(session.start());
    try {
      for await (const ev of streamResearch(graph, input)) {
        if (clientGone) break; // breaking cancels the underlying graph stream
        write(session.handle(ev));
      }
      if (!clientGone) {
        const terminal = session.finish();
        write([terminal]);
        if (terminal.event === "brief") {
          const { brief, evidence } = terminal.data as ResearchBriefEvent;
          try {
            const id = await insertBrief(conn, { brief, evidence });
            console.log(`[research] stored brief #${id} for ${brief.ticker} (${brief.verdict.label})`);
          } catch (error) {
            console.error(`[research] failed to store brief for ${ticker}:`, error);
          }
        }
      }
    } catch (error) {
      // The stream iterator rejects mid-flight (e.g. missing ANTHROPIC_API_KEY
      // after router + technicals already streamed) — emit a clean error event.
      if (!clientGone) write([session.error(error)]);
    } finally {
      res.end();
    }
  });

  return app;
}
