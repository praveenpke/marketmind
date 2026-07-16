/**
 * Finnhub real-time quote source — wss://ws.finnhub.io trades, used when
 * FINNHUB_API_KEY is set. Reconnects with capped exponential backoff and
 * re-subscribes the current ticker set on every (re)connect.
 */
import WebSocket from "ws";
import { QuoteSchema, type Quote } from "@marketmind/shared";
import type { QuoteListener, QuoteSource } from "./source.js";

/** Raw Finnhub socket payload (see https://finnhub.io/docs/api/websocket-trades). */
interface FinnhubMessage {
  type?: string;
  data?: Array<{ s?: string; p?: number; t?: number; v?: number }>;
}

/**
 * Shape one raw Finnhub socket message into relay quotes. Non-trade messages
 * (pings) and malformed payloads yield an empty array.
 */
export function parseFinnhubMessage(raw: string): Quote[] {
  let msg: FinnhubMessage;
  try {
    msg = JSON.parse(raw) as FinnhubMessage;
  } catch {
    return [];
  }
  if (msg.type !== "trade" || !Array.isArray(msg.data)) return [];
  const quotes: Quote[] = [];
  for (const trade of msg.data) {
    if (typeof trade.s !== "string" || typeof trade.p !== "number" || typeof trade.t !== "number") {
      continue;
    }
    const parsed = QuoteSchema.safeParse({
      ticker: trade.s.toUpperCase(),
      price: trade.p,
      timestamp: trade.t, // Finnhub trade timestamps are already epoch ms
      source: "finnhub",
    });
    if (parsed.success) quotes.push(parsed.data);
  }
  return quotes;
}

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

export class FinnhubSource implements QuoteSource {
  readonly name = "finnhub";
  private readonly tickers = new Set<string>();
  private readonly listeners = new Set<QuoteListener>();
  private ws: WebSocket | null = null;
  private backoffMs = INITIAL_BACKOFF_MS;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly apiKey: string,
    private readonly log: (msg: string) => void = (msg) => console.warn(`[finnhub] ${msg}`),
  ) {}

  subscribe(ticker: string): void {
    const t = ticker.toUpperCase();
    if (this.tickers.has(t)) return;
    this.tickers.add(t);
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "subscribe", symbol: t }));
    } else {
      this.connect();
    }
  }

  unsubscribe(ticker: string): void {
    const t = ticker.toUpperCase();
    if (!this.tickers.delete(t)) return;
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "unsubscribe", symbol: t }));
    }
  }

  onQuote(listener: QuoteListener): void {
    this.listeners.add(listener);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.ws = null;
  }

  private connect(): void {
    if (this.stopped || this.ws) return;
    const ws = new WebSocket(`wss://ws.finnhub.io/?token=${this.apiKey}`);
    this.ws = ws;

    ws.on("open", () => {
      this.backoffMs = INITIAL_BACKOFF_MS;
      for (const t of this.tickers) ws.send(JSON.stringify({ type: "subscribe", symbol: t }));
    });
    ws.on("message", (raw) => {
      for (const quote of parseFinnhubMessage(String(raw))) {
        for (const listener of this.listeners) listener(quote);
      }
    });
    ws.on("error", (err) => this.log(`socket error: ${err.message}`));
    ws.on("close", () => {
      this.ws = null;
      if (this.stopped || this.tickers.size === 0) return;
      this.log(`disconnected — reconnecting in ${this.backoffMs}ms`);
      this.reconnectTimer = setTimeout(() => this.connect(), this.backoffMs);
      this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
    });
  }
}
