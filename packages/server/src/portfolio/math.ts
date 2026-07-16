/**
 * Pure paper-trading position math — no I/O, unit-tested with synthetic fills.
 *
 * Accounting method: running average cost.
 *   - Buys re-weight `avgCost` across old and new shares; nothing is realized.
 *   - Sells realize `quantity × (price − avgCost)` and leave `avgCost`
 *     untouched on the remaining shares; selling the last share closes the lot.
 */
import type { PortfolioPosition, PortfolioSnapshot, Quote, TradeSide } from "@marketmind/shared";

/** An open lot as persisted in DuckDB (`paper_positions`). */
export interface PositionLot {
  ticker: string;
  quantity: number;
  avgCost: number;
}

export interface FillResult {
  /** The lot after the fill — null when a sell closes it entirely. */
  position: PositionLot | null;
  /** P&L realized by this fill (0 for buys). */
  realizedPnl: number;
}

/** Thrown when a sell exceeds the held quantity — callers map this to a 400. */
export class OversellError extends Error {
  constructor(ticker: string, held: number, requested: number) {
    super(
      held === 0
        ? `Cannot sell ${requested} ${ticker} — no open position`
        : `Cannot sell ${requested} ${ticker} — only ${held} share${held === 1 ? "" : "s"} held`,
    );
    this.name = "OversellError";
  }
}

/** Apply a market fill to a lot (or to no lot for an opening buy). */
export function applyFill(
  position: PositionLot | null,
  ticker: string,
  side: TradeSide,
  quantity: number,
  price: number,
): FillResult {
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw new Error(`Fill quantity must be positive, got ${quantity}`);
  }
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Fill price must be positive, got ${price}`);
  }

  if (side === "buy") {
    if (position === null) {
      return { position: { ticker, quantity, avgCost: price }, realizedPnl: 0 };
    }
    const totalQty = position.quantity + quantity;
    const avgCost = (position.quantity * position.avgCost + quantity * price) / totalQty;
    return { position: { ticker, quantity: totalQty, avgCost }, realizedPnl: 0 };
  }

  const held = position?.quantity ?? 0;
  if (position === null || quantity > held) throw new OversellError(ticker, held, quantity);

  const realizedPnl = quantity * (price - position.avgCost);
  const remaining = position.quantity - quantity;
  return {
    position: remaining === 0 ? null : { ...position, quantity: remaining },
    realizedPnl,
  };
}

export interface AccountState {
  cash: number;
  startingCash: number;
  realizedPnl: number;
  tradeCount: number;
}

/**
 * Compute the full account snapshot from open lots + the latest quote per
 * ticker. Lots without a quote yet are valued at cost basis (unrealized 0).
 */
export function computeSnapshot(
  account: AccountState,
  lots: readonly PositionLot[],
  latestQuotes: ReadonlyMap<string, Quote>,
  asOf: number = Date.now(),
): PortfolioSnapshot {
  const positions: PortfolioPosition[] = [...lots]
    .sort((a, b) => a.ticker.localeCompare(b.ticker))
    .map((lot) => {
      const quote = latestQuotes.get(lot.ticker) ?? null;
      const costBasis = lot.quantity * lot.avgCost;
      const marketValue = quote ? lot.quantity * quote.price : costBasis;
      return {
        ticker: lot.ticker,
        quantity: lot.quantity,
        avgCost: lot.avgCost,
        costBasis,
        lastPrice: quote ? quote.price : null,
        lastQuoteAt: quote ? quote.timestamp : null,
        marketValue,
        unrealizedPnl: marketValue - costBasis,
      };
    });

  const marketValue = positions.reduce((sum, p) => sum + p.marketValue, 0);
  const unrealizedPnl = positions.reduce((sum, p) => sum + p.unrealizedPnl, 0);
  const equity = account.cash + marketValue;
  return {
    asOf,
    startingCash: account.startingCash,
    cash: account.cash,
    marketValue,
    equity,
    realizedPnl: account.realizedPnl,
    unrealizedPnl,
    totalPnl: equity - account.startingCash,
    tradeCount: account.tradeCount,
    positions,
  };
}
