/**
 * WebSocket quote relay at `/ws/quotes`.
 *
 * Protocol (shared zod schemas in @marketmind/shared quotes.ts):
 *   client → { type: "subscribe" | "unsubscribe", tickers: ["AAPL", ...] }
 *   server → { type: "quote", quote: { ticker, price, timestamp, source } }
 *            { type: "subscribed", tickers: [...] }   // ack with full set
 *            { type: "portfolio", portfolio: {...} }  // paper-trading snapshot
 *            { type: "error", message }
 *
 * Ticker subscriptions are reference-counted across consumers via the shared
 * QuoteFeed (this relay's clients + the paper-trading engine's held tickers).
 * Portfolio snapshots are pushed to EVERY client — on connect, on every fill,
 * and whenever a held ticker ticks (the engine recomputes P&L server-side).
 */
import type { Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  QuoteSubscriptionMessageSchema,
  TickerSchema,
  type QuoteRelayMessage,
} from "@marketmind/shared";
import type { PaperTradingEngine } from "../portfolio/engine.js";
import type { QuoteFeed } from "./feed.js";

export function attachQuoteRelay(
  server: Server,
  feed: QuoteFeed,
  portfolio: PaperTradingEngine,
): WebSocketServer {
  const wss = new WebSocketServer({ server, path: "/ws/quotes" });
  const clientTickers = new Map<WebSocket, Set<string>>();

  const send = (ws: WebSocket, message: QuoteRelayMessage): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };

  feed.onQuote((quote) => {
    for (const [ws, tickers] of clientTickers) {
      if (tickers.has(quote.ticker)) send(ws, { type: "quote", quote });
    }
  });

  portfolio.onSnapshot((snapshot) => {
    for (const ws of clientTickers.keys()) send(ws, { type: "portfolio", portfolio: snapshot });
  });

  wss.on("connection", (ws) => {
    const tickers = new Set<string>();
    clientTickers.set(ws, tickers);
    send(ws, { type: "portfolio", portfolio: portfolio.snapshot() });

    ws.on("message", (raw) => {
      const parsed = safeParseSubscription(String(raw));
      if (!parsed.ok) {
        send(ws, { type: "error", message: parsed.error });
        return;
      }
      for (const ticker of parsed.tickers) {
        if (parsed.action === "subscribe") {
          if (!tickers.has(ticker)) {
            tickers.add(ticker);
            feed.retain(ticker);
          }
        } else if (tickers.delete(ticker)) {
          feed.release(ticker);
        }
      }
      send(ws, { type: "subscribed", tickers: [...tickers].sort() });
    });

    ws.on("close", () => {
      for (const ticker of tickers) feed.release(ticker);
      clientTickers.delete(ws);
    });
  });

  return wss;
}

type ParsedSubscription =
  | { ok: true; action: "subscribe" | "unsubscribe"; tickers: string[] }
  | { ok: false; error: string };

function safeParseSubscription(raw: string): ParsedSubscription {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "expected a JSON message" };
  }
  const message = QuoteSubscriptionMessageSchema.safeParse(json);
  if (!message.success) {
    return {
      ok: false,
      error: 'expected { type: "subscribe" | "unsubscribe", tickers: ["AAPL", ...] }',
    };
  }
  const tickers: string[] = [];
  for (const rawTicker of message.data.tickers) {
    const ticker = TickerSchema.safeParse(rawTicker);
    if (!ticker.success) return { ok: false, error: `invalid ticker "${rawTicker}"` };
    tickers.push(ticker.data);
  }
  return { ok: true, action: message.data.type, tickers };
}
