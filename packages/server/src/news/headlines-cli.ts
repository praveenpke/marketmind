/**
 * Live smoke check for the keyless news layer — no LLM, no keys.
 * Fetches Google News RSS for a ticker, curates (30-day window, dedupe, cap),
 * and prints the headlines.
 *
 *   npx tsx src/news/headlines-cli.ts AAPL      (from packages/server)
 */
import { NEWS_WINDOW_DAYS, MAX_ARTICLES } from "../agents/news.js";
import { curateHeadlines } from "./curate.js";
import { GoogleNewsRssSource } from "./google-rss.js";

const ticker = (process.argv[2] ?? "AAPL").trim().toUpperCase();
const now = new Date();
const from = new Date(now.getTime() - NEWS_WINDOW_DAYS * 86_400_000);

const source = new GoogleNewsRssSource();
const raw = await source.fetchHeadlines({ ticker, query: `${ticker} stock`, from, to: now });
const curated = curateHeadlines(raw, { from, to: now, limit: MAX_ARTICLES });

console.log(`source=${source.name} query="${ticker} stock" window=${NEWS_WINDOW_DAYS}d`);
console.log(`raw items: ${raw.length}, curated (deduped, capped at ${MAX_ARTICLES}): ${curated.length}\n`);
for (const a of curated) {
  console.log(`- [${a.publishedAt}] ${a.title} (${a.sourceName})`);
}
