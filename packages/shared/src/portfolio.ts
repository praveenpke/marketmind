import { z } from "zod";
import { TickerSchema } from "./prices.js";

/**
 * Paper-trading types shared by the server engine, the REST API and the
 * dashboard. One virtual account: market buy/sell fills at the latest live
 * quote, positions carry a running average cost, and realized P&L books on
 * every sell.
 */

export const PAPER_STARTING_CASH = 100_000;

export const TradeSideSchema = z.enum(["buy", "sell"]);
export type TradeSide = z.infer<typeof TradeSideSchema>;

/** Body of `POST /api/trade` — a market order in whole shares. */
export const TradeRequestSchema = z.object({
  ticker: TickerSchema,
  side: TradeSideSchema,
  quantity: z.number().int().positive().max(1_000_000),
});
export type TradeRequest = z.infer<typeof TradeRequestSchema>;

/** An executed fill, as persisted in the DuckDB `paper_trades` table. */
export const TradeSchema = z.object({
  id: z.number(),
  ticker: z.string().min(1),
  side: TradeSideSchema,
  quantity: z.number().positive(),
  /** Fill price — the latest live quote at execution time. */
  price: z.number().positive(),
  /** quantity × price. */
  notional: z.number(),
  /** Realized P&L booked by this fill (0 for buys, avg-cost method for sells). */
  realizedPnl: z.number(),
  /** ISO timestamp (server clock). */
  executedAt: z.string(),
});
export type Trade = z.infer<typeof TradeSchema>;

/** An open position enriched with the latest quote for live P&L. */
export const PortfolioPositionSchema = z.object({
  ticker: z.string().min(1),
  quantity: z.number().positive(),
  avgCost: z.number().positive(),
  costBasis: z.number(),
  /** Latest live quote price, or null before the first tick after boot. */
  lastPrice: z.number().nullable(),
  /** Unix ms of the latest quote, or null before the first tick. */
  lastQuoteAt: z.number().nullable(),
  /** quantity × lastPrice (cost basis when no quote yet). */
  marketValue: z.number(),
  /** quantity × (lastPrice − avgCost); 0 when no quote yet. */
  unrealizedPnl: z.number(),
});
export type PortfolioPosition = z.infer<typeof PortfolioPositionSchema>;

/**
 * Full account snapshot. Recomputed server-side as live quotes tick and
 * pushed over the `/ws/quotes` WebSocket as a `portfolio` message.
 */
export const PortfolioSnapshotSchema = z.object({
  /** Unix ms when this snapshot was computed. */
  asOf: z.number(),
  startingCash: z.number(),
  cash: z.number(),
  /** Σ position market values. */
  marketValue: z.number(),
  /** cash + marketValue. */
  equity: z.number(),
  realizedPnl: z.number(),
  unrealizedPnl: z.number(),
  /** equity − startingCash. */
  totalPnl: z.number(),
  /** Number of fills ever executed (lets clients refetch history on change). */
  tradeCount: z.number(),
  positions: z.array(PortfolioPositionSchema),
});
export type PortfolioSnapshot = z.infer<typeof PortfolioSnapshotSchema>;

/** Response of `POST /api/trade`. */
export const TradeResponseSchema = z.object({
  trade: TradeSchema,
  portfolio: PortfolioSnapshotSchema,
});
export type TradeResponse = z.infer<typeof TradeResponseSchema>;

/** Response of `GET /api/portfolio`. */
export const PortfolioResponseSchema = z.object({
  portfolio: PortfolioSnapshotSchema,
  /** Most recent fills, newest first. */
  trades: z.array(TradeSchema),
});
export type PortfolioResponse = z.infer<typeof PortfolioResponseSchema>;
