import { z } from "zod";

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
