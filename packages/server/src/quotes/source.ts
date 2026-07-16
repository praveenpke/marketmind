/**
 * Live-quote source abstraction. Two implementations, same interface and the
 * same relayed message shape (`Quote` from @marketmind/shared):
 *
 * - `FinnhubSource` — real-time trades over wss://ws.finnhub.io (needs
 *   FINNHUB_API_KEY).
 * - `StooqPollingSource` — keyless default: polls Stooq quote snapshots every
 *   15s server-side.
 *
 * The WebSocket relay (`relay.ts`) subscribes/unsubscribes tickers as
 * dashboard clients come and go and fans emitted quotes out to them.
 */
import type { Quote } from "@marketmind/shared";

export type QuoteListener = (quote: Quote) => void;

export interface QuoteSource {
  readonly name: string;
  /** Start delivering quotes for a ticker (idempotent). */
  subscribe(ticker: string): void;
  /** Stop delivering quotes for a ticker (idempotent). */
  unsubscribe(ticker: string): void;
  /** Register a listener for every quote from this source. */
  onQuote(listener: QuoteListener): void;
  /** Tear down sockets/timers (server shutdown). */
  stop(): void;
}
