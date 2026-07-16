/**
 * Reference-counted wrapper around a QuoteSource, shared by every consumer
 * that needs live quotes:
 *
 *   - the `/ws/quotes` relay retains each ticker per subscribed client, and
 *   - the paper-trading engine retains every ticker it holds a position in
 *     (so P&L keeps ticking even with no dashboard open).
 *
 * The underlying source (Finnhub socket or Stooq poller) only tracks tickers
 * at least one consumer wants; without shared counting, one consumer's
 * unsubscribe would silently kill the other's stream.
 */
import type { QuoteListener, QuoteSource } from "./source.js";

export class QuoteFeed {
  private readonly refCounts = new Map<string, number>();

  constructor(private readonly source: QuoteSource) {}

  get sourceName(): string {
    return this.source.name;
  }

  /** Start (or keep) delivering quotes for a ticker. Balanced by release(). */
  retain(ticker: string): void {
    const t = ticker.toUpperCase();
    const count = (this.refCounts.get(t) ?? 0) + 1;
    this.refCounts.set(t, count);
    if (count === 1) this.source.subscribe(t);
  }

  /** Drop one retention; the source unsubscribes when nobody wants the ticker. */
  release(ticker: string): void {
    const t = ticker.toUpperCase();
    const count = (this.refCounts.get(t) ?? 0) - 1;
    if (count <= 0) {
      this.refCounts.delete(t);
      this.source.unsubscribe(t);
    } else {
      this.refCounts.set(t, count);
    }
  }

  /** Register a listener for every quote from the source. */
  onQuote(listener: QuoteListener): void {
    this.source.onQuote(listener);
  }
}
