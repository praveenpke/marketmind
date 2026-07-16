/**
 * WebSocket quote relay at `/ws/quotes`.
 *
 * Protocol (shared zod schemas in @marketmind/shared quotes.ts):
 *   client → { type: "subscribe" | "unsubscribe", tickers: ["AAPL", ...] }
 *   server → { type: "quote", quote: { ticker, price, timestamp, source } }
 *            { type: "subscribed", tickers: [...] }   // ack with full set
 *            { type: "error", message }
 *
 * Ticker subscriptions are reference-counted across clients: the underlying
 * source (Finnhub socket or Stooq poller) only tracks tickers at least one
 * client wants.
 */
import type { Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  QuoteSubscriptionMessageSchema,
  TickerSchema,
  type QuoteRelayMessage,
} from "@marketmind/shared";
import type { QuoteSource } from "./source.js";

export function attachQuoteRelay(server: Server, source: QuoteSource): WebSocketServer {
  const wss = new WebSocketServer({ server, path: "/ws/quotes" });
  const clientTickers = new Map<WebSocket, Set<string>>();
  const refCounts = new Map<string, number>();

  const send = (ws: WebSocket, message: QuoteRelayMessage): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };

  const retain = (ticker: string): void => {
    const count = (refCounts.get(ticker) ?? 0) + 1;
    refCounts.set(ticker, count);
    if (count === 1) source.subscribe(ticker);
  };

  const release = (ticker: string): void => {
    const count = (refCounts.get(ticker) ?? 0) - 1;
    if (count <= 0) {
      refCounts.delete(ticker);
      source.unsubscribe(ticker);
    } else {
      refCounts.set(ticker, count);
    }
  };

  source.onQuote((quote) => {
    for (const [ws, tickers] of clientTickers) {
      if (tickers.has(quote.ticker)) send(ws, { type: "quote", quote });
    }
  });

  wss.on("connection", (ws) => {
    const tickers = new Set<string>();
    clientTickers.set(ws, tickers);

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
            retain(ticker);
          }
        } else if (tickers.delete(ticker)) {
          release(ticker);
        }
      }
      send(ws, { type: "subscribed", tickers: [...tickers].sort() });
    });

    ws.on("close", () => {
      for (const ticker of tickers) release(ticker);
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
