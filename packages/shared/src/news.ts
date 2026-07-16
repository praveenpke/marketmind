import { z } from "zod";
import { ArticleCitationSchema } from "./citations.js";

const IsoTimestampSchema = z.iso.datetime({ offset: true });

/** Per-article sentiment label assigned by the news agent. */
export const SentimentLabelSchema = z.enum(["bullish", "bearish", "neutral"]);
export type SentimentLabel = z.infer<typeof SentimentLabelSchema>;

/** A normalized headline from any news source (Google News RSS or Finnhub). */
export const NewsArticleSchema = z.object({
  title: z.string().min(1),
  url: z.url(),
  /** ISO-8601 publication timestamp. */
  publishedAt: IsoTimestampSchema,
  /** Publisher name, e.g. "Reuters". */
  sourceName: z.string().min(1),
});
export type NewsArticle = z.infer<typeof NewsArticleSchema>;

/** A headline after per-article sentiment classification. */
export const ClassifiedArticleSchema = NewsArticleSchema.extend({
  sentiment: SentimentLabelSchema,
  /** Signed sentiment strength: -1 (max bearish) .. +1 (max bullish). */
  score: z.number().min(-1).max(1),
  /** One-line justification from the classifier. */
  rationale: z.string().min(1),
  /** Article citation for the debate/synthesis citation gate. */
  citation: ArticleCitationSchema,
});
export type ClassifiedArticle = z.infer<typeof ClassifiedArticleSchema>;

/** Counts of articles per sentiment label. */
export const SentimentDistributionSchema = z.object({
  bullish: z.number().int().min(0),
  bearish: z.number().int().min(0),
  neutral: z.number().int().min(0),
});
export type SentimentDistribution = z.infer<typeof SentimentDistributionSchema>;

/**
 * Output of the news/sentiment agent: last-30-days headlines classified
 * per-article, plus pure-code aggregation. Every article carries its own
 * { type: "article", url, headline } citation.
 */
export const NewsReportSchema = z.object({
  ticker: z.string().min(1),
  /** When the report was generated (ISO-8601). */
  asOf: IsoTimestampSchema,
  /** Lookback window in days (30 per spec). */
  windowDays: z.number().int().positive(),
  /** Search query sent to the news source. */
  query: z.string().min(1),
  /** Which source produced the headlines, e.g. "google-news-rss" or "finnhub". */
  sourceName: z.string().min(1),
  articleCount: z.number().int().min(0),
  distribution: SentimentDistributionSchema,
  /** Unweighted mean of per-article scores. Null when there are no articles. */
  averageScore: z.number().min(-1).max(1).nullable(),
  /**
   * Recency-weighted mean (7-day half-life), so this week's news outweighs
   * three-week-old news. Null when there are no articles.
   */
  recencyWeightedScore: z.number().min(-1).max(1).nullable(),
  /** Overall call derived from the recency-weighted score. */
  overall: SentimentLabelSchema,
  articles: z.array(ClassifiedArticleSchema),
});
export type NewsReport = z.infer<typeof NewsReportSchema>;
