import { z } from "zod";

/** Inclusive date range (YYYY-MM-DD) that a piece of evidence covers. */
export const DateRangeSchema = z.object({
  start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD"),
  end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD"),
});

export type DateRange = z.infer<typeof DateRangeSchema>;

/** Evidence from an SEC EDGAR filing (fundamentals agent). */
export const FilingCitationSchema = z.object({
  type: z.literal("filing"),
  accessionNumber: z.string().min(1),
  url: z.url(),
  snippet: z.string().min(1),
});

export type FilingCitation = z.infer<typeof FilingCitationSchema>;

/**
 * Evidence from the DuckDB price history (technicals agent): the exact SQL
 * that produced the stat plus the date range it covered. The SQL embeds the
 * ticker literal so the citation is copy-paste runnable against the DB.
 */
export const PriceSeriesCitationSchema = z.object({
  type: z.literal("price-series"),
  sql: z.string().min(1),
  dateRange: DateRangeSchema,
});

export type PriceSeriesCitation = z.infer<typeof PriceSeriesCitationSchema>;

/** Evidence from a news article (news/sentiment agent). */
export const ArticleCitationSchema = z.object({
  type: z.literal("article"),
  url: z.url(),
  headline: z.string().min(1),
  /** ISO-8601 publication timestamp when the feed provides one. */
  publishedAt: z.string().optional(),
});

export type ArticleCitation = z.infer<typeof ArticleCitationSchema>;

/**
 * A citation backing a claim in an agent report or the research brief.
 * Discriminated on `type` so downstream consumers (debate/synthesis nodes,
 * the dashboard footnotes) can render each kind appropriately.
 */
export const CitationSchema = z.discriminatedUnion("type", [
  FilingCitationSchema,
  PriceSeriesCitationSchema,
  ArticleCitationSchema,
]);

export type Citation = z.infer<typeof CitationSchema>;
