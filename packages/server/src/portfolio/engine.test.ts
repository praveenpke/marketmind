/**
 * Paper-trading engine tests over an in-memory DuckDB and a synthetic quote
 * source (no network): fills at the latest quote, overspend/oversell guards,
 * persistence across an engine restart, and live snapshot pushes on ticks.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import type { Quote } from "@marketmind/shared";
import { QuoteFeed } from "../quotes/feed.js";
import type { QuoteListener, QuoteSource } from "../quotes/source.js";
import { PaperTradingEngine, TradeError } from "./engine.js";

/** Synthetic source: emits a scripted price immediately on subscribe. */
class FakeSource implements QuoteSource {
  readonly name = "fake";
  readonly prices = new Map<string, number>();
  readonly subscribed = new Set<string>();
  private readonly listeners = new Set<QuoteListener>();

  subscribe(ticker: string): void {
    this.subscribed.add(ticker);
    const price = this.prices.get(ticker);
    if (price !== undefined) this.tick(ticker, price);
  }
  unsubscribe(ticker: string): void {
    this.subscribed.delete(ticker);
  }
  onQuote(listener: QuoteListener): void {
    this.listeners.add(listener);
  }
  stop(): void {}

  tick(ticker: string, price: number, timestamp = Date.now()): void {
    this.prices.set(ticker, price);
    const quote: Quote = { ticker, price, timestamp, source: "stooq" };
    for (const listener of this.listeners) listener(quote);
  }
}

describe("PaperTradingEngine", () => {
  let conn: DuckDBConnection;
  let source: FakeSource;
  let feed: QuoteFeed;

  const makeEngine = (): Promise<PaperTradingEngine> =>
    PaperTradingEngine.create({ conn, feed, quoteWaitMs: 300 });

  beforeEach(async () => {
    const instance = await DuckDBInstance.create(":memory:");
    conn = await instance.connect();
    source = new FakeSource();
    feed = new QuoteFeed(source);
  });

  it("starts with $100k cash and no positions", async () => {
    const engine = await makeEngine();
    const snap = engine.snapshot();
    expect(snap).toMatchObject({ cash: 100_000, equity: 100_000, totalPnl: 0, tradeCount: 0 });
    expect(snap.positions).toEqual([]);
  });

  it("buys at the latest quote, sells part, and books realized P&L", async () => {
    source.prices.set("AAPL", 100);
    const engine = await makeEngine();

    const buy = await engine.trade({ ticker: "AAPL", side: "buy", quantity: 100 });
    expect(buy.trade).toMatchObject({ side: "buy", quantity: 100, price: 100, notional: 10_000 });
    expect(buy.portfolio.cash).toBe(90_000);
    expect(buy.portfolio.positions[0]).toMatchObject({ ticker: "AAPL", quantity: 100, avgCost: 100 });

    source.tick("AAPL", 110);
    const sell = await engine.trade({ ticker: "AAPL", side: "sell", quantity: 40 });
    expect(sell.trade.realizedPnl).toBe(40 * 10);
    expect(sell.portfolio.cash).toBe(90_000 + 40 * 110);
    expect(sell.portfolio.realizedPnl).toBe(400);
    expect(sell.portfolio.positions[0]).toMatchObject({ quantity: 60, avgCost: 100, unrealizedPnl: 600 });
    expect(sell.portfolio.equity).toBeCloseTo(94_400 + 60 * 110, 8);
    expect(sell.portfolio.tradeCount).toBe(2);
  });

  it("rejects overspending and overselling with 400s, no-quote with 503", async () => {
    source.prices.set("NVDA", 1_000);
    const engine = await makeEngine();

    await expect(engine.trade({ ticker: "NVDA", side: "buy", quantity: 101 })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("Insufficient cash"),
    });
    await expect(engine.trade({ ticker: "NVDA", side: "sell", quantity: 1 })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("no open position"),
    });

    await engine.trade({ ticker: "NVDA", side: "buy", quantity: 10 });
    await expect(engine.trade({ ticker: "NVDA", side: "sell", quantity: 11 })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("only 10 shares held"),
    });

    // GHOST never ticks → the quote wait times out with a 503.
    const rejection = await engine.trade({ ticker: "GHOST", side: "buy", quantity: 1 }).catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(TradeError);
    expect((rejection as TradeError).status).toBe(503);
    // Failed trades must not leak feed retention.
    expect(source.subscribed.has("GHOST")).toBe(false);
  });

  it("persists account, positions and fills across an engine restart", async () => {
    source.prices.set("MSFT", 400);
    const engine = await makeEngine();
    await engine.trade({ ticker: "MSFT", side: "buy", quantity: 50 });
    await engine.trade({ ticker: "MSFT", side: "sell", quantity: 20 });

    const reloaded = await PaperTradingEngine.create({ conn, feed: new QuoteFeed(source) });
    const snap = reloaded.snapshot();
    expect(snap.cash).toBe(100_000 - 50 * 400 + 20 * 400);
    expect(snap.tradeCount).toBe(2);
    expect(snap.positions[0]).toMatchObject({ ticker: "MSFT", quantity: 30, avgCost: 400 });
    // Held tickers are re-retained on boot so live P&L resumes.
    expect(source.subscribed.has("MSFT")).toBe(true);

    const trades = await reloaded.trades();
    expect(trades).toHaveLength(2);
    expect(trades[0]).toMatchObject({ side: "sell", quantity: 20 }); // newest first
  });

  it("pushes a snapshot to listeners when a held ticker ticks (and only then)", async () => {
    source.prices.set("AAPL", 100);
    const engine = await makeEngine();
    await engine.trade({ ticker: "AAPL", side: "buy", quantity: 10 });

    const pushes: number[] = [];
    engine.onSnapshot((snap) => pushes.push(snap.unrealizedPnl));

    source.tick("SPY", 500); // not held — no push
    expect(pushes).toEqual([]);
    source.tick("AAPL", 103);
    expect(pushes).toEqual([30]);

    // Selling the whole lot releases the feed and stops the pushes.
    await engine.trade({ ticker: "AAPL", side: "sell", quantity: 10 });
    expect(source.subscribed.has("AAPL")).toBe(false);
    const count = pushes.length;
    source.tick("AAPL", 200);
    expect(pushes.length).toBe(count);
  });
});
