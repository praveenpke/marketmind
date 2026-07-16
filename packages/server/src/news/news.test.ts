/**
 * Unit tests for the news/sentiment module. All fixtures are synthetic
 * (allowed in tests only); no network and no LLM calls — the classifier is
 * injected, so the batching/mapping and aggregation math are tested pure.
 */
import { describe, expect, it } from "vitest";
import { NewsReportSchema, type NewsArticle } from "@marketmind/shared";
import { analyzeNews } from "../agents/news.js";
import {
  OVERALL_THRESHOLD,
  RECENCY_HALF_LIFE_DAYS,
  aggregateSentiment,
  recencyWeight,
} from "./aggregate.js";
import { curateHeadlines } from "./curate.js";
import { parseFinnhubNews } from "./finnhub.js";
import { buildGoogleNewsUrl, parseGoogleNewsRss } from "./google-rss.js";
import {
  batchArticles,
  classifyArticles,
  type ArticleClassification,
  type HeadlineClassifier,
} from "./sentiment.js";
import type { HeadlineSource } from "./types.js";

const NOW = new Date("2026-07-16T12:00:00.000Z");
const DAY_MS = 86_400_000;

function article(overrides: Partial<NewsArticle> & { title: string }): NewsArticle {
  return {
    url: `https://example.com/${encodeURIComponent(overrides.title)}`,
    publishedAt: NOW.toISOString(),
    sourceName: "Example Wire",
    ...overrides,
  };
}

function daysAgo(n: number): string {
  return new Date(NOW.getTime() - n * DAY_MS).toISOString();
}

// ---------------------------------------------------------------------------
// Google News RSS
// ---------------------------------------------------------------------------

const RSS_ITEM = (title: string, url: string, pubDate: string, source: string) => `
    <item>
      <title>${title} - ${source}</title>
      <link>${url}</link>
      <guid isPermaLink="false">guid-${url}</guid>
      <pubDate>${pubDate}</pubDate>
      <source url="https://${source.toLowerCase()}.com">${source}</source>
    </item>`;

const RSS_XML = (items: string) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>"AAPL stock" - Google News</title>
  <language>en-US</language>${items}
</channel></rss>`;

describe("buildGoogleNewsUrl", () => {
  it("encodes the query and pins the en-US edition params", () => {
    expect(buildGoogleNewsUrl("AAPL stock")).toBe(
      "https://news.google.com/rss/search?q=AAPL%20stock&hl=en-US&gl=US&ceid=US:en",
    );
  });
});

describe("parseGoogleNewsRss", () => {
  it("normalizes items: strips source suffix, ISO dates, source name", () => {
    const xml = RSS_XML(
      RSS_ITEM("Apple hits record high", "https://a.com/1", "Wed, 15 Jul 2026 09:30:00 GMT", "CNBC") +
        RSS_ITEM("iPhone demand slips", "https://b.com/2", "Tue, 14 Jul 2026 11:00:00 GMT", "Reuters"),
    );
    const articles = parseGoogleNewsRss(xml);
    expect(articles).toEqual([
      {
        title: "Apple hits record high",
        url: "https://a.com/1",
        publishedAt: "2026-07-15T09:30:00.000Z",
        sourceName: "CNBC",
      },
      {
        title: "iPhone demand slips",
        url: "https://b.com/2",
        publishedAt: "2026-07-14T11:00:00.000Z",
        sourceName: "Reuters",
      },
    ]);
  });

  it("handles a single <item> (fast-xml-parser returns an object, not array)", () => {
    const xml = RSS_XML(
      RSS_ITEM("Lone story", "https://a.com/solo", "Wed, 15 Jul 2026 09:30:00 GMT", "Bloomberg"),
    );
    expect(parseGoogleNewsRss(xml)).toHaveLength(1);
  });

  it("skips items with missing links or unparseable pubDate", () => {
    const xml = RSS_XML(`
      <item><title>No link</title><pubDate>Wed, 15 Jul 2026 09:30:00 GMT</pubDate></item>
      <item><title>Bad date</title><link>https://a.com/x</link><pubDate>not a date</pubDate></item>
      ${RSS_ITEM("Good one", "https://a.com/ok", "Wed, 15 Jul 2026 09:30:00 GMT", "CNBC")}`);
    const articles = parseGoogleNewsRss(xml);
    expect(articles).toHaveLength(1);
    expect(articles[0]?.title).toBe("Good one");
  });

  it("returns [] for an empty channel", () => {
    expect(parseGoogleNewsRss(RSS_XML(""))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Finnhub
// ---------------------------------------------------------------------------

describe("parseFinnhubNews", () => {
  it("normalizes epoch-second timestamps and skips incomplete items", () => {
    const articles = parseFinnhubNews([
      { headline: "Apple beats", url: "https://f.com/1", datetime: 1784548800, source: "Reuters" },
      { headline: "", url: "https://f.com/2", datetime: 1784548800 }, // no headline
      { headline: "No time", url: "https://f.com/3" }, // no datetime
      "garbage",
    ]);
    expect(articles).toEqual([
      {
        title: "Apple beats",
        url: "https://f.com/1",
        publishedAt: new Date(1784548800 * 1000).toISOString(),
        sourceName: "Reuters",
      },
    ]);
  });

  it("returns [] for non-array payloads", () => {
    expect(parseFinnhubNews({ error: "rate limited" })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Curation: 30-day window, dedupe, cap
// ---------------------------------------------------------------------------

describe("curateHeadlines", () => {
  const window = { from: new Date(NOW.getTime() - 30 * DAY_MS), to: NOW, limit: 20 };

  it("drops articles outside the 30-day window", () => {
    const kept = curateHeadlines(
      [
        article({ title: "fresh", publishedAt: daysAgo(1) }),
        article({ title: "edge", publishedAt: daysAgo(30) }),
        article({ title: "stale", publishedAt: daysAgo(31) }),
        article({ title: "future", publishedAt: daysAgo(-1) }),
      ],
      window,
    );
    expect(kept.map((a) => a.title)).toEqual(["fresh", "edge"]);
  });

  it("dedupes by URL and by normalized title, keeping the newest", () => {
    const kept = curateHeadlines(
      [
        article({ title: "Apple Hits Record High!", url: "https://a.com/1", publishedAt: daysAgo(2) }),
        article({ title: "apple hits record high", url: "https://b.com/2", publishedAt: daysAgo(1) }),
        article({ title: "Different story", url: "https://b.com/2", publishedAt: daysAgo(3) }),
        article({ title: "Unique", url: "https://c.com/3", publishedAt: daysAgo(4) }),
      ],
      window,
    );
    expect(kept.map((a) => a.url)).toEqual(["https://b.com/2", "https://c.com/3"]);
  });

  it("sorts newest-first and caps at the limit", () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      article({ title: `story ${i}`, publishedAt: daysAgo(i * 0.5) }),
    );
    const kept = curateHeadlines(many, { ...window, limit: 5 });
    expect(kept).toHaveLength(5);
    expect(kept.map((a) => a.title)).toEqual(["story 0", "story 1", "story 2", "story 3", "story 4"]);
  });
});

// ---------------------------------------------------------------------------
// Classification plumbing (injected classifier — no LLM)
// ---------------------------------------------------------------------------

function fixedClassifier(
  make: (i: number) => Omit<ArticleClassification, "index">,
): HeadlineClassifier {
  return async (_ticker, batch) => batch.map((_, i) => ({ index: i, ...make(i) }));
}

describe("batchArticles", () => {
  it("chunks into batches of the given size", () => {
    const articles = Array.from({ length: 23 }, (_, i) => article({ title: `t${i}` }));
    const batches = batchArticles(articles, 10);
    expect(batches.map((b) => b.length)).toEqual([10, 10, 3]);
  });

  it("rejects a non-positive batch size", () => {
    expect(() => batchArticles([], 0)).toThrow(/positive integer/);
  });
});

describe("classifyArticles", () => {
  it("maps batch-local indexes back to articles and attaches article citations", async () => {
    const articles = Array.from({ length: 12 }, (_, i) =>
      article({ title: `story ${i}`, url: `https://x.com/${i}` }),
    );
    const calls: number[] = [];
    const classifier: HeadlineClassifier = async (ticker, batch) => {
      expect(ticker).toBe("AAPL");
      calls.push(batch.length);
      return batch.map((_, i) => ({
        index: i,
        sentiment: "bullish" as const,
        score: 0.5,
        rationale: "up",
      }));
    };

    const classified = await classifyArticles("AAPL", articles, { classifier, batchSize: 5 });
    expect(calls).toEqual([5, 5, 2]); // batched, not per-headline
    expect(classified).toHaveLength(12);
    expect(classified[7]).toMatchObject({
      title: "story 7",
      sentiment: "bullish",
      score: 0.5,
      citation: { type: "article", url: "https://x.com/7", headline: "story 7" },
    });
  });

  it("defaults dropped indexes to neutral instead of failing", async () => {
    const articles = [article({ title: "kept" }), article({ title: "dropped" })];
    const classifier: HeadlineClassifier = async () => [
      { index: 0, sentiment: "bearish", score: -0.8, rationale: "down" },
      // index 1 missing
    ];
    const classified = await classifyArticles("AAPL", articles, { classifier });
    expect(classified[0]?.sentiment).toBe("bearish");
    expect(classified[1]).toMatchObject({ sentiment: "neutral", score: 0 });
    expect(classified[1]?.rationale).toMatch(/no result/i);
  });
});

// ---------------------------------------------------------------------------
// Aggregation (pure math)
// ---------------------------------------------------------------------------

describe("aggregateSentiment", () => {
  it("returns a null-score neutral aggregate for zero articles", () => {
    expect(aggregateSentiment([], NOW)).toEqual({
      distribution: { bullish: 0, bearish: 0, neutral: 0 },
      averageScore: null,
      recencyWeightedScore: null,
      overall: "neutral",
    });
  });

  it("counts the label distribution and averages scores", () => {
    const agg = aggregateSentiment(
      [
        { sentiment: "bullish", score: 0.8, publishedAt: NOW.toISOString() },
        { sentiment: "bullish", score: 0.4, publishedAt: NOW.toISOString() },
        { sentiment: "bearish", score: -0.6, publishedAt: NOW.toISOString() },
        { sentiment: "neutral", score: 0, publishedAt: NOW.toISOString() },
      ],
      NOW,
    );
    expect(agg.distribution).toEqual({ bullish: 2, bearish: 1, neutral: 1 });
    expect(agg.averageScore).toBeCloseTo(0.15, 10);
    // All same-age → recency weighting equals the plain mean.
    expect(agg.recencyWeightedScore).toBeCloseTo(0.15, 10);
  });

  it("halves an article's weight every 7 days", () => {
    expect(recencyWeight(0)).toBe(1);
    expect(recencyWeight(RECENCY_HALF_LIFE_DAYS)).toBeCloseTo(0.5, 10);
    expect(recencyWeight(2 * RECENCY_HALF_LIFE_DAYS)).toBeCloseTo(0.25, 10);
  });

  it("weights recent news above old news", () => {
    // Fresh bullish +1 (weight 1) vs 14-day-old bearish -1 (weight 0.25):
    // weighted = (1 - 0.25) / 1.25 = 0.6, while the plain average is 0.
    const agg = aggregateSentiment(
      [
        { sentiment: "bullish", score: 1, publishedAt: NOW.toISOString() },
        { sentiment: "bearish", score: -1, publishedAt: daysAgo(14) },
      ],
      NOW,
    );
    expect(agg.averageScore).toBeCloseTo(0, 10);
    expect(agg.recencyWeightedScore).toBeCloseTo(0.6, 10);
    expect(agg.overall).toBe("bullish");
  });

  it("stays neutral inside the ±threshold band", () => {
    const agg = aggregateSentiment(
      [{ sentiment: "bullish", score: OVERALL_THRESHOLD, publishedAt: NOW.toISOString() }],
      NOW,
    );
    expect(agg.overall).toBe("neutral");
  });
});

// ---------------------------------------------------------------------------
// Agent end-to-end (injected source + classifier — no network, no LLM)
// ---------------------------------------------------------------------------

function fakeSource(articles: NewsArticle[]): HeadlineSource {
  return {
    name: "fake-source",
    fetchHeadlines: async () => articles,
  };
}

describe("analyzeNews", () => {
  it("rejects malformed tickers", async () => {
    await expect(analyzeNews("not a ticker!")).rejects.toThrow(/Invalid ticker/);
  });

  it("produces a schema-valid NewsReport with per-article citations", async () => {
    const source = fakeSource([
      article({ title: "Apple crushes earnings", url: "https://n.com/1", publishedAt: daysAgo(1) }),
      article({ title: "Apple faces EU probe", url: "https://n.com/2", publishedAt: daysAgo(3) }),
      article({ title: "Ancient history", url: "https://n.com/3", publishedAt: daysAgo(45) }),
    ]);
    const classifier = fixedClassifier((i) =>
      i === 0
        ? { sentiment: "bullish", score: 0.9, rationale: "beat" }
        : { sentiment: "bearish", score: -0.3, rationale: "probe" },
    );

    const report = await analyzeNews("aapl", { source, classifier, now: NOW });
    expect(NewsReportSchema.parse(report)).toEqual(report);
    expect(report.ticker).toBe("AAPL"); // uppercased
    expect(report.sourceName).toBe("fake-source");
    expect(report.windowDays).toBe(30);
    expect(report.articleCount).toBe(2); // 45-day-old story filtered out
    expect(report.distribution).toEqual({ bullish: 1, bearish: 1, neutral: 0 });
    expect(report.overall).toBe("bullish"); // fresher bullish outweighs bearish
    expect(report.articles.map((a) => a.citation)).toEqual([
      {
        type: "article",
        url: "https://n.com/1",
        headline: "Apple crushes earnings",
        publishedAt: daysAgo(1),
      },
      {
        type: "article",
        url: "https://n.com/2",
        headline: "Apple faces EU probe",
        publishedAt: daysAgo(3),
      },
    ]);
  });

  it("yields an empty neutral report when no recent headlines exist", async () => {
    const report = await analyzeNews("AAPL", {
      source: fakeSource([]),
      classifier: fixedClassifier(() => ({ sentiment: "neutral", score: 0, rationale: "n/a" })),
      now: NOW,
    });
    expect(report.articleCount).toBe(0);
    expect(report.averageScore).toBeNull();
    expect(report.overall).toBe("neutral");
  });
});
