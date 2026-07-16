/**
 * Finnhub company-news headline source — the alternative to Google News RSS
 * behind the same HeadlineSource interface, selected automatically when
 * FINNHUB_API_KEY is present in .env.
 *
 * Endpoint: GET https://finnhub.io/api/v1/company-news?symbol=<T>&from=<d>&to=<d>&token=<key>
 */
import type { NewsArticle } from "@marketmind/shared";
import type { HeadlineQuery, HeadlineSource } from "./types.js";

/** Shape of one entry in Finnhub's company-news response. */
export interface FinnhubNewsItem {
  headline?: unknown;
  url?: unknown;
  /** Unix epoch seconds. */
  datetime?: unknown;
  source?: unknown;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Normalize a Finnhub company-news payload. Pure — unit-tested with synthetic
 * payloads. Items missing a headline, url, or timestamp are skipped.
 */
export function parseFinnhubNews(payload: unknown): NewsArticle[] {
  if (!Array.isArray(payload)) return [];
  const articles: NewsArticle[] = [];
  for (const item of payload as FinnhubNewsItem[]) {
    const title = typeof item.headline === "string" ? item.headline.trim() : "";
    const url = typeof item.url === "string" ? item.url.trim() : "";
    const datetime = typeof item.datetime === "number" ? item.datetime : NaN;
    if (!title || !url || !Number.isFinite(datetime) || datetime <= 0) continue;
    articles.push({
      title,
      url,
      publishedAt: new Date(datetime * 1000).toISOString(),
      sourceName: typeof item.source === "string" && item.source.trim() ? item.source.trim() : "Finnhub",
    });
  }
  return articles;
}

export class FinnhubNewsSource implements HeadlineSource {
  readonly name = "finnhub";

  constructor(private readonly apiKey: string) {
    if (!apiKey) throw new Error("FinnhubNewsSource requires a non-empty API key.");
  }

  async fetchHeadlines(query: HeadlineQuery): Promise<NewsArticle[]> {
    const params = new URLSearchParams({
      symbol: query.ticker,
      from: isoDate(query.from),
      to: isoDate(query.to),
      token: this.apiKey,
    });
    const res = await fetch(`https://finnhub.io/api/v1/company-news?${params}`);
    if (!res.ok) {
      throw new Error(`Finnhub company-news request failed: HTTP ${res.status} for ${query.ticker}`);
    }
    return parseFinnhubNews(await res.json());
  }
}
