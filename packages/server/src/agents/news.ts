/**
 * News/sentiment agent (pipeline node 4).
 *
 * Pulls last-30-days headlines (Google News RSS by default — keyless; Finnhub
 * company-news when FINNHUB_API_KEY is set), classifies sentiment per article
 * with the shared Haiku client (batched), then aggregates in pure code.
 * Citations are article URLs via the shared Citation schema.
 *
 * The LangGraph news node should just call `analyzeNews(ticker)` and store
 * the result in state.sentiment.
 */
import { NewsReportSchema, type NewsReport } from "@marketmind/shared";
import { aggregateSentiment } from "../news/aggregate.js";
import { curateHeadlines } from "../news/curate.js";
import { FinnhubNewsSource } from "../news/finnhub.js";
import { GoogleNewsRssSource } from "../news/google-rss.js";
import { classifyArticles, type HeadlineClassifier } from "../news/sentiment.js";
import type { HeadlineSource } from "../news/types.js";

/** Same strict ticker shape the technicals agent enforces. */
const TICKER_RE = /^[A-Z0-9.\-]{1,10}$/;

export const NEWS_WINDOW_DAYS = 30;

/** Cap on classified articles per run (keeps the Haiku batch cost bounded). */
export const MAX_ARTICLES = 20;

const DAY_MS = 86_400_000;

/**
 * Pick the headline source: Finnhub company-news when a key is configured
 * (never called in keyless dev), otherwise keyless Google News RSS.
 * dotenv is loaded by the shared llm module, imported via sentiment.ts.
 */
export function defaultHeadlineSource(): HeadlineSource {
  const key = process.env["FINNHUB_API_KEY"];
  return key ? new FinnhubNewsSource(key) : new GoogleNewsRssSource();
}

export interface NewsAgentOptions {
  /** Headline provider; defaults to Finnhub-if-keyed else Google News RSS. */
  source?: HeadlineSource;
  /** Sentiment classifier; defaults to the batched Haiku classifier. */
  classifier?: HeadlineClassifier;
  /** "Now" for the lookback window and recency weighting (tests inject this). */
  now?: Date;
  maxArticles?: number;
}

/**
 * Run the news/sentiment agent for a ticker and return a validated NewsReport.
 * Throws a clear error for malformed tickers or source failures; a ticker
 * with zero recent headlines yields an empty (neutral) report, not an error.
 */
export async function analyzeNews(
  rawTicker: string,
  options: NewsAgentOptions = {},
): Promise<NewsReport> {
  const ticker = rawTicker.trim().toUpperCase();
  if (!TICKER_RE.test(ticker)) {
    throw new Error(
      `Invalid ticker "${rawTicker}" — expected 1-10 characters from A-Z, 0-9, "." or "-".`,
    );
  }

  const now = options.now ?? new Date();
  const from = new Date(now.getTime() - NEWS_WINDOW_DAYS * DAY_MS);
  const source = options.source ?? defaultHeadlineSource();
  const query = `${ticker} stock`;

  const raw = await source.fetchHeadlines({ ticker, query, from, to: now });
  const headlines = curateHeadlines(raw, {
    from,
    to: now,
    limit: options.maxArticles ?? MAX_ARTICLES,
  });

  const classifyOptions = options.classifier ? { classifier: options.classifier } : {};
  const articles = await classifyArticles(ticker, headlines, classifyOptions);
  const aggregate = aggregateSentiment(articles, now);

  return NewsReportSchema.parse({
    ticker,
    asOf: now.toISOString(),
    windowDays: NEWS_WINDOW_DAYS,
    query,
    sourceName: source.name,
    articleCount: articles.length,
    ...aggregate,
    articles,
  });
}
