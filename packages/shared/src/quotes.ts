import { z } from "zod";
import { PortfolioSnapshotSchema } from "./portfolio.js";

/** A live quote tick relayed to the dashboard over the WebSocket. */
export const QuoteSchema = z.object({
  ticker: z.string().min(1),
  price: z.number(),
  /** Unix epoch milliseconds. */
  timestamp: z.number(),
  /** Where the quote came from: real-time Finnhub socket or keyless Stooq polling. */
  source: z.enum(["finnhub", "stooq"]),
});

export type Quote = z.infer<typeof QuoteSchema>;

/**
 * Client → server message on the `/ws/quotes` WebSocket: manage the set of
 * tickers this client wants live quotes for.
 */
export const QuoteSubscriptionMessageSchema = z.object({
  type: z.enum(["subscribe", "unsubscribe"]),
  tickers: z.array(z.string().min(1)).min(1),
});

export type QuoteSubscriptionMessage = z.infer<typeof QuoteSubscriptionMessageSchema>;

/**
 * Server → client messages on `/ws/quotes`. The shape is identical whether
 * quotes originate from the Finnhub socket or keyless Stooq polling.
 */
export const QuoteRelayMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("quote"), quote: QuoteSchema }),
  /** Acknowledges a subscription change with the client's full ticker set. */
  z.object({ type: z.literal("subscribed"), tickers: z.array(z.string()) }),
  /** Paper-trading account snapshot — pushed on connect, on every fill, and as held tickers tick. */
  z.object({ type: z.literal("portfolio"), portfolio: PortfolioSnapshotSchema }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);

export type QuoteRelayMessage = z.infer<typeof QuoteRelayMessageSchema>;
