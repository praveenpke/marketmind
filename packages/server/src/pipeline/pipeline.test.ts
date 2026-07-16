/**
 * Unit tests for the pipeline's pure seams — no LLM calls, no network:
 *  - the citation-enforcement gate (synthetic briefs: valid, missing
 *    citation, dangling evidence ID, malformed shape),
 *  - the evidence-ID builders over synthetic agent reports,
 *  - graph construction/compilation (in-memory DuckDB, structure asserted).
 */
import { DuckDBInstance } from "@duckdb/node-api";
import { describe, expect, it } from "vitest";
import type {
  FundamentalsReport,
  NewsReport,
  TechnicalsReport,
} from "@marketmind/shared";
import { validateBriefCitations } from "./citation-gate.js";
import { fundamentalsEvidence, newsEvidence, technicalsEvidence } from "./evidence.js";
import { buildResearchGraph } from "./graph.js";

// ---------------------------------------------------------------------------
// Citation gate
// ---------------------------------------------------------------------------

const KNOWN_IDS = new Set(["F1", "F2", "T1", "T2", "N1"]);

function syntheticBrief(claims: { claim: string; evidenceIds: string[] }[]): unknown {
  return {
    ticker: "AAPL",
    question: "Is AAPL an attractive investment right now?",
    thesis: "Synthetic thesis for gate testing.",
    keyRisks: ["Synthetic risk"],
    verdict: { label: "neutral", confidence: 0.5 },
    claims,
  };
}

describe("validateBriefCitations (citation gate)", () => {
  it("accepts a brief where every claim cites known evidence IDs", () => {
    const result = validateBriefCitations(
      syntheticBrief([
        { claim: "Revenue grew", evidenceIds: ["F1", "F2"] },
        { claim: "Golden cross in place", evidenceIds: ["T1"] },
        { claim: "Coverage is bullish", evidenceIds: ["N1", "T2"] },
      ]),
      KNOWN_IDS,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.brief.claims).toHaveLength(3);
      expect(result.brief.verdict.label).toBe("neutral");
    }
  });

  it("rejects a brief containing a claim with no citation", () => {
    const result = validateBriefCitations(
      syntheticBrief([
        { claim: "Revenue grew", evidenceIds: ["F1"] },
        { claim: "Vibes are good", evidenceIds: [] },
      ]),
      KNOWN_IDS,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]).toContain('Claim 2 ("Vibes are good")');
      expect(result.problems[0]).toContain("cites no evidence");
    }
  });

  it("rejects a brief citing a dangling evidence ID", () => {
    const result = validateBriefCitations(
      syntheticBrief([{ claim: "Margins expanded", evidenceIds: ["F1", "F9"] }]),
      KNOWN_IDS,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]).toContain('unknown evidence ID "F9"');
    }
  });

  it("reports every problem across multiple bad claims at once", () => {
    const result = validateBriefCitations(
      syntheticBrief([
        { claim: "Uncited", evidenceIds: [] },
        { claim: "Dangling", evidenceIds: ["Z1"] },
        { claim: "Fine", evidenceIds: ["T1"] },
      ]),
      KNOWN_IDS,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems).toHaveLength(2);
  });

  it("rejects a structurally malformed brief with schema problems", () => {
    const result = validateBriefCitations(
      { ticker: "AAPL", thesis: "", claims: [] },
      KNOWN_IDS,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Evidence builders
// ---------------------------------------------------------------------------

const FILING_SOURCE = {
  type: "filing" as const,
  accessionNumber: "0000320193-24-000123",
  url: "https://www.sec.gov/Archives/edgar/data/320193/aapl-10k.htm",
  snippet: "synthetic snippet",
};

const SQL_CITATION = {
  type: "price-series" as const,
  sql: "SELECT 1",
  dateRange: { start: "2020-01-01", end: "2026-07-15" },
};

const SYNTHETIC_FUNDAMENTALS: FundamentalsReport = {
  ticker: "AAPL",
  cik: "0000320193",
  entityName: "Apple Inc.",
  latestTenK: null,
  latestTenQ: null,
  annualRevenue: [
    {
      fiscalYear: 2024,
      periodStart: "2023-10-01",
      periodEnd: "2024-09-28",
      valueUsd: 391_035_000_000,
      source: FILING_SOURCE,
    },
  ],
  margins: {
    fiscalYear: 2024,
    gross: { value: 0.462, source: FILING_SOURCE },
    operating: null,
    net: { value: 0.24, source: FILING_SOURCE },
  },
  debt: {
    asOf: "2024-09-28",
    longTermDebtUsd: { value: 85_750_000_000, source: FILING_SOURCE },
    totalLiabilitiesUsd: null,
    stockholdersEquityUsd: { value: 56_950_000_000, source: FILING_SOURCE },
    debtToEquity: 1.51,
  },
  riskFactorDeltas: [
    {
      change: "new",
      topic: "AI regulation",
      detail: "Added a risk factor on AI regulatory exposure.",
      source: FILING_SOURCE,
    },
  ],
  mdAndASummary: { summary: "Synthetic MD&A summary.", source: FILING_SOURCE },
};

const SYNTHETIC_TECHNICALS: TechnicalsReport = {
  ticker: "AAPL",
  asOf: "2026-07-15",
  returns: {
    "1m": { value: 0.02, citation: SQL_CITATION },
    "6m": { value: null, citation: SQL_CITATION },
    "1y": { value: 0.566, citation: SQL_CITATION },
    "5y": { value: 1.8, citation: SQL_CITATION },
  },
  maxDrawdown: {
    value: {
      drawdown: -0.822,
      peakDate: "1991-04-02",
      peakClose: 0.6,
      troughDate: "1997-12-23",
      troughClose: 0.11,
    },
    citation: SQL_CITATION,
  },
  week52: {
    value: { high: 260, low: 180, currentClose: 259, positionInRange: 0.99 },
    citation: SQL_CITATION,
  },
  sma: {
    value: { sma50: 250, sma200: 230, crossover: "golden", lastCrossoverDate: "2025-05-01" },
    citation: SQL_CITATION,
  },
  volatility: {
    value: { realized30dAnnualized: 0.365, percentileVsOwnHistory: 0.754 },
    citation: SQL_CITATION,
  },
};

const SYNTHETIC_NEWS: NewsReport = {
  ticker: "AAPL",
  asOf: "2026-07-15T00:00:00.000Z",
  windowDays: 30,
  query: "AAPL stock",
  sourceName: "google-news-rss",
  articleCount: 2,
  distribution: { bullish: 1, bearish: 1, neutral: 0 },
  averageScore: 0,
  recencyWeightedScore: 0.1,
  overall: "neutral",
  articles: [
    {
      title: "Apple beats estimates",
      url: "https://example.com/beat",
      publishedAt: "2026-07-10T12:00:00.000Z",
      sourceName: "Reuters",
      sentiment: "bullish",
      score: 0.7,
      rationale: "Earnings beat.",
      citation: {
        type: "article",
        url: "https://example.com/beat",
        headline: "Apple beats estimates",
        publishedAt: "2026-07-10T12:00:00.000Z",
      },
    },
    {
      title: "Apple faces new lawsuit",
      url: "https://example.com/suit",
      publishedAt: "2026-07-01T09:00:00.000Z",
      sourceName: "Bloomberg",
      sentiment: "bearish",
      score: -0.5,
      rationale: "Legal risk.",
      citation: {
        type: "article",
        url: "https://example.com/suit",
        headline: "Apple faces new lawsuit",
      },
    },
  ],
};

describe("evidence builders", () => {
  it("assigns sequential F-ids to every cited fundamentals fact", () => {
    const items = fundamentalsEvidence(SYNTHETIC_FUNDAMENTALS);
    // 1 revenue + 2 margins + 2 debt + 1 risk delta + 1 MD&A = 7
    expect(items.map((i) => i.id)).toEqual(["F1", "F2", "F3", "F4", "F5", "F6", "F7"]);
    expect(items.every((i) => i.kind === "fundamentals")).toBe(true);
    expect(items[0]?.statement).toContain("FY2024 revenue was $391.0B");
    expect(items.every((i) => i.citation.type === "filing")).toBe(true);
  });

  it("assigns T-ids, skipping stats with null values", () => {
    const items = technicalsEvidence(SYNTHETIC_TECHNICALS);
    // 3 non-null returns (6m is null) + drawdown + 52w + sma + vol = 7
    expect(items.map((i) => i.id)).toEqual(["T1", "T2", "T3", "T4", "T5", "T6", "T7"]);
    expect(items.some((i) => i.statement.includes("6-month"))).toBe(false);
    expect(items.some((i) => i.statement.includes("golden cross"))).toBe(true);
    expect(items.every((i) => i.citation.type === "price-series")).toBe(true);
  });

  it("assigns one N-id per classified article, passing the citation through", () => {
    const items = newsEvidence(SYNTHETIC_NEWS);
    expect(items.map((i) => i.id)).toEqual(["N1", "N2"]);
    expect(items[0]?.statement).toContain("Apple beats estimates");
    expect(items[0]?.citation).toEqual(SYNTHETIC_NEWS.articles[0]?.citation);
  });
});

// ---------------------------------------------------------------------------
// Graph construction
// ---------------------------------------------------------------------------

describe("buildResearchGraph", () => {
  it("compiles with the spec's nodes and parallel fan-out edges", async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    await conn.run("CREATE TABLE prices (ticker VARCHAR, date DATE, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, volume BIGINT)");

    const graph = buildResearchGraph(conn);
    const drawable = await graph.getGraphAsync();
    const nodeIds = Object.keys(drawable.nodes);
    for (const node of ["router", "fundamentals-agent", "technicals-agent", "news-agent", "debate", "synthesis"]) {
      expect(nodeIds).toContain(node);
    }
    const edges = drawable.edges.map((e) => `${e.source}->${e.target}`);
    // True parallel fan-out from the router …
    expect(edges).toContain("router->fundamentals-agent");
    expect(edges).toContain("router->technicals-agent");
    expect(edges).toContain("router->news-agent");
    // … joined into the debate, then synthesis with its retry loop.
    expect(edges).toContain("debate->synthesis");
    expect(edges).toContain("synthesis->synthesis");
  });
});
