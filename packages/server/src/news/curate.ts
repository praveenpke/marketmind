/**
 * Pure headline curation: window filter, dedupe, sort, cap. Applied to every
 * source's output so Google RSS and Finnhub get identical treatment.
 */
import type { NewsArticle } from "@marketmind/shared";

export interface CurateOptions {
  /** Inclusive window start. */
  from: Date;
  /** Inclusive window end. */
  to: Date;
  /** Keep at most this many (newest-first) articles. */
  limit: number;
}

/** Canonical form of a headline used for duplicate detection. */
function titleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Filter to the [from, to] window, drop duplicates (same URL or same
 * normalized title — Google aggregates the same story from many outlets),
 * sort newest-first, and cap at `limit`.
 */
export function curateHeadlines(articles: NewsArticle[], options: CurateOptions): NewsArticle[] {
  const fromMs = options.from.getTime();
  const toMs = options.to.getTime();

  const inWindow = articles.filter((a) => {
    const t = Date.parse(a.publishedAt);
    return !Number.isNaN(t) && t >= fromMs && t <= toMs;
  });

  const sorted = [...inWindow].sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));

  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();
  const unique: NewsArticle[] = [];
  for (const article of sorted) {
    const url = article.url;
    const key = titleKey(article.title);
    if (seenUrls.has(url) || seenTitles.has(key)) continue;
    seenUrls.add(url);
    seenTitles.add(key);
    unique.push(article);
    if (unique.length >= options.limit) break;
  }
  return unique;
}
