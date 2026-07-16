import type { NewsArticle } from "@marketmind/shared";

/** Parameters for a headline lookup. */
export interface HeadlineQuery {
  /** Validated, uppercased ticker (used directly by Finnhub). */
  ticker: string;
  /** Free-text search string (used by Google News RSS), e.g. "AAPL stock". */
  query: string;
  /** Inclusive window start. */
  from: Date;
  /** Inclusive window end (usually "now"). */
  to: Date;
}

/**
 * A headline provider. Implementations return raw normalized articles;
 * window filtering, dedupe, and capping happen downstream in `curate.ts`
 * so every source gets identical treatment.
 */
export interface HeadlineSource {
  readonly name: string;
  fetchHeadlines(query: HeadlineQuery): Promise<NewsArticle[]>;
}
