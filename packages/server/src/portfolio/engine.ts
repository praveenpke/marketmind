/**
 * Paper-trading engine: one virtual account filling market orders at the
 * latest live quote.
 *
 * - Latest-quote cache: listens to every quote on the shared feed; a trade on
 *   a ticker without a fresh quote retains it on the feed and waits for the
 *   first tick (Stooq polls a new ticker immediately, ~1–3s).
 * - Live P&L: the engine retains every held ticker on the feed itself, so
 *   snapshots keep recomputing as quotes tick even with no dashboard client;
 *   each recompute is pushed to onSnapshot listeners (the ws relay).
 * - Persistence: state lives in memory for reads, and every fill writes
 *   through to DuckDB (store/portfolio.ts); boot reloads from the tables.
 * - Trades are serialized through a promise queue — one fill mutates
 *   cash/positions at a time, so concurrent HTTP requests can't oversell.
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import {
  PAPER_STARTING_CASH,
  type PortfolioSnapshot,
  type Quote,
  type Trade,
  type TradeRequest,
} from "@marketmind/shared";
import type { QuoteFeed } from "../quotes/feed.js";
import {
  ensurePortfolioTables,
  loadAccount,
  loadPositions,
  persistFill,
  recentTrades,
} from "../store/portfolio.js";
import { applyFill, computeSnapshot, OversellError, type AccountState, type PositionLot } from "./math.js";

/** Trade rejection with the HTTP status the API should answer with. */
export class TradeError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "TradeError";
  }
}

export interface EngineOptions {
  conn: DuckDBConnection;
  feed: QuoteFeed;
  startingCash?: number;
  /** Quotes older than this are considered stale for fills (default 90s ≈ 6 poll cycles). */
  quoteFreshnessMs?: number;
  /** How long a trade waits for a first tick on a cold ticker (default 12s). */
  quoteWaitMs?: number;
  now?: () => number;
}

export type SnapshotListener = (snapshot: PortfolioSnapshot) => void;

export class PaperTradingEngine {
  private account: AccountState;
  private readonly positions = new Map<string, PositionLot>();
  private readonly latestQuotes = new Map<string, Quote>();
  private readonly listeners = new Set<SnapshotListener>();
  private readonly quoteWaiters = new Map<string, Set<(quote: Quote) => void>>();
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly conn: DuckDBConnection,
    private readonly feed: QuoteFeed,
    account: AccountState,
    lots: PositionLot[],
    private readonly quoteFreshnessMs: number,
    private readonly quoteWaitMs: number,
    private readonly now: () => number,
  ) {
    this.account = account;
    for (const lot of lots) {
      this.positions.set(lot.ticker, lot);
      // Held tickers stay live so P&L keeps ticking without a dashboard open.
      this.feed.retain(lot.ticker);
    }
    this.feed.onQuote((quote) => this.handleQuote(quote));
  }

  static async create(options: EngineOptions): Promise<PaperTradingEngine> {
    await ensurePortfolioTables(options.conn, options.startingCash ?? PAPER_STARTING_CASH);
    const account = await loadAccount(options.conn);
    const lots = await loadPositions(options.conn);
    return new PaperTradingEngine(
      options.conn,
      options.feed,
      account,
      lots,
      options.quoteFreshnessMs ?? 90_000,
      options.quoteWaitMs ?? 12_000,
      options.now ?? Date.now,
    );
  }

  onSnapshot(listener: SnapshotListener): void {
    this.listeners.add(listener);
  }

  snapshot(): PortfolioSnapshot {
    return computeSnapshot(this.account, [...this.positions.values()], this.latestQuotes, this.now());
  }

  trades(limit = 50): Promise<Trade[]> {
    return recentTrades(this.conn, limit);
  }

  /** Execute a market order at the latest live quote. Throws TradeError on rejection. */
  trade(request: TradeRequest): Promise<{ trade: Trade; portfolio: PortfolioSnapshot }> {
    const run = this.queue.then(() => this.executeTrade(request));
    // Keep the queue alive after rejections; callers still see the error via `run`.
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async executeTrade(
    request: TradeRequest,
  ): Promise<{ trade: Trade; portfolio: PortfolioSnapshot }> {
    const { ticker, side, quantity } = request;
    const quote = await this.freshQuote(ticker);
    const price = quote.price;
    const lot = this.positions.get(ticker) ?? null;

    if (side === "buy") {
      const cost = quantity * price;
      if (cost > this.account.cash + 1e-9) {
        throw new TradeError(
          `Insufficient cash: ${quantity} ${ticker} @ ${price.toFixed(2)} costs $${cost.toFixed(2)} ` +
            `but only $${this.account.cash.toFixed(2)} is available`,
          400,
        );
      }
    }

    let result;
    try {
      result = applyFill(lot, ticker, side, quantity, price);
    } catch (error) {
      if (error instanceof OversellError) throw new TradeError(error.message, 400);
      throw error;
    }

    const signedNotional = side === "buy" ? -quantity * price : quantity * price;
    const nextAccount: AccountState = {
      ...this.account,
      cash: this.account.cash + signedNotional,
      realizedPnl: this.account.realizedPnl + result.realizedPnl,
      tradeCount: this.account.tradeCount + 1,
    };

    const trade = await persistFill(this.conn, {
      ticker,
      side,
      quantity,
      price,
      realizedPnl: result.realizedPnl,
      cash: nextAccount.cash,
      totalRealizedPnl: nextAccount.realizedPnl,
      position: result.position,
    });

    // Persisted — now mutate memory and adjust feed retention for the lot.
    this.account = nextAccount;
    const hadLot = lot !== null;
    if (result.position === null) {
      this.positions.delete(ticker);
      if (hadLot) this.feed.release(ticker);
    } else {
      this.positions.set(ticker, result.position);
      if (!hadLot) this.feed.retain(ticker);
    }

    const portfolio = this.snapshot();
    this.emit(portfolio);
    return { trade, portfolio };
  }

  /** Latest quote if fresh, else retain the ticker and await its first tick. */
  private async freshQuote(ticker: string): Promise<Quote> {
    const cached = this.latestQuotes.get(ticker);
    if (cached && this.now() - cached.timestamp <= this.quoteFreshnessMs) return cached;

    // Register the waiter BEFORE retaining: sources may tick synchronously on
    // subscribe, and the first tick must not slip past the waiter.
    const firstTick = new Promise<Quote>((resolve, reject) => {
      const waiters = this.quoteWaiters.get(ticker) ?? new Set();
      this.quoteWaiters.set(ticker, waiters);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = (quote: Quote): void => {
        if (timer !== undefined) clearTimeout(timer);
        resolve(quote);
      };
      waiters.add(waiter);
      timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(
          new TradeError(
            `No live quote for ${ticker} after ${Math.round(this.quoteWaitMs / 1000)}s — ` +
              `the ${this.feed.sourceName} source has not ticked yet, try again shortly`,
            503,
          ),
        );
      }, this.quoteWaitMs);
    });

    this.feed.retain(ticker);
    try {
      return await firstTick;
    } finally {
      this.feed.release(ticker);
    }
  }

  private handleQuote(quote: Quote): void {
    this.latestQuotes.set(quote.ticker, quote);

    const waiters = this.quoteWaiters.get(quote.ticker);
    if (waiters && waiters.size > 0) {
      this.quoteWaiters.delete(quote.ticker);
      for (const waiter of waiters) waiter(quote);
    }

    // Only held tickers move the account — push a fresh snapshot on their ticks.
    if (this.positions.has(quote.ticker)) this.emit(this.snapshot());
  }

  private emit(snapshot: PortfolioSnapshot): void {
    for (const listener of this.listeners) listener(snapshot);
  }
}
