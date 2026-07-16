/**
 * Google News RSS headline source (keyless).
 *
 * Endpoint: https://news.google.com/rss/search?q=<query>&hl=en-US&gl=US&ceid=US:en
 * Parsed server-side with fast-xml-parser. Quirks handled here:
 *   - `<item>` may be a single object (one result) or an array
 *   - `<source url="...">CNBC</source>` becomes { "#text": "CNBC", "@_url": ... }
 *   - item titles carry a trailing " - <Source>" suffix that we strip
 *   - `pubDate` is RFC-822; normalized to ISO-8601
 */
import { XMLParser } from "fast-xml-parser";
import type { NewsArticle } from "@marketmind/shared";
import type { HeadlineQuery, HeadlineSource } from "./types.js";

const USER_AGENT = "MarketMind/0.1 (praveenkumar199324@gmail.com)";

export function buildGoogleNewsUrl(query: string): string {
  return `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
}

interface RssSource {
  "#text"?: unknown;
  "@_url"?: unknown;
}

interface RssItem {
  title?: unknown;
  link?: unknown;
  pubDate?: unknown;
  source?: unknown;
}

/** Coerce fast-xml-parser's "single child is not an array" behavior. */
function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function asText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number") return String(value);
  return null;
}

function sourceName(source: unknown): string | null {
  if (typeof source === "string") return source.trim() || null;
  if (typeof source === "object" && source !== null) {
    return asText((source as RssSource)["#text"]);
  }
  return null;
}

/** Strip Google's " - <Source>" suffix from an item title. */
export function stripSourceSuffix(title: string, source: string | null): string {
  if (source && title.endsWith(` - ${source}`)) {
    return title.slice(0, -(source.length + 3)).trim();
  }
  // Fall back to stripping the last " - ..." segment only when it matches nothing else.
  return title.trim();
}

/**
 * Parse a Google News RSS body into normalized articles. Pure — unit-tested
 * against synthetic XML. Items missing a title, link, or a parseable pubDate
 * are skipped rather than fabricated.
 */
export function parseGoogleNewsRss(xml: string): NewsArticle[] {
  const parser = new XMLParser({ ignoreAttributes: false });
  const parsed: unknown = parser.parse(xml);
  const channel = (parsed as { rss?: { channel?: { item?: unknown } } }).rss?.channel;
  const items = asArray(channel?.item) as RssItem[];

  const articles: NewsArticle[] = [];
  for (const item of items) {
    const rawTitle = asText(item.title);
    const url = asText(item.link);
    const pubDate = asText(item.pubDate);
    if (!rawTitle || !url || !pubDate) continue;

    const publishedMs = Date.parse(pubDate);
    if (Number.isNaN(publishedMs)) continue;

    const source = sourceName(item.source);
    articles.push({
      title: stripSourceSuffix(rawTitle, source),
      url,
      publishedAt: new Date(publishedMs).toISOString(),
      sourceName: source ?? "Google News",
    });
  }
  return articles;
}

export class GoogleNewsRssSource implements HeadlineSource {
  readonly name = "google-news-rss";

  async fetchHeadlines(query: HeadlineQuery): Promise<NewsArticle[]> {
    const url = buildGoogleNewsUrl(query.query);
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
    if (!res.ok) {
      throw new Error(`Google News RSS request failed: HTTP ${res.status} for ${url}`);
    }
    return parseGoogleNewsRss(await res.text());
  }
}
