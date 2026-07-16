/**
 * Unit tests for the API's pure logic: SSE frame serialization, the
 * started/finished/retrying progress session, ticker search ranking, and
 * chart downsampling over an in-memory DuckDB (synthetic fixtures only).
 */
import { describe, expect, it } from "vitest";
import { DuckDBInstance } from "@duckdb/node-api";
import type { Constituent, EvidenceItem, ResearchBrief } from "@marketmind/shared";
import type { ResearchStateType } from "../pipeline/graph.js";
import { clampPoints, fetchPriceHistory } from "./prices.js";
import { searchTickers } from "./search.js";
import { formatSseFrame, ResearchSseSession } from "./sse.js";

const evidence = (id: string): EvidenceItem => ({
  id,
  kind: "technicals",
  statement: `fact ${id}`,
  citation: {
    type: "price-series",
    sql: "SELECT 1",
    dateRange: { start: "2020-01-01", end: "2020-12-31" },
  },
});

const brief: ResearchBrief = {
  ticker: "AAPL",
  question: "Is AAPL attractive?",
  thesis: "Yes, on momentum.",
  keyRisks: ["valuation"],
  verdict: { label: "bullish", confidence: 0.7 },
  claims: [{ claim: "1y return is strong", evidenceIds: ["T1"] }],
};

const update = (u: Record<string, unknown>): Partial<ResearchStateType> =>
  u as Partial<ResearchStateType>;

describe("formatSseFrame", () => {
  it("serializes event name and single-line JSON data", () => {
    const wire = formatSseFrame({
      event: "progress",
      data: { node: "router", status: "started", evidenceAdded: 0, detail: "" },
    });
    expect(wire).toBe(
      'event: progress\ndata: {"node":"router","status":"started","evidenceAdded":0,"detail":""}\n\n',
    );
  });
});

describe("ResearchSseSession", () => {
  it("streams started/finished progress through the full pipeline topology", () => {
    const session = new ResearchSseSession();
    expect(session.start()).toEqual([
      { event: "progress", data: { node: "router", status: "started", evidenceAdded: 0, detail: "" } },
    ]);

    // Router finished → the three parallel agents start.
    const afterRouter = session.handle({
      node: "router",
      update: update({ ticker: "AAPL", hasPrices: true, hasFiler: true }),
    });
    expect(afterRouter.map((f) => `${(f.data as { node: string }).node}:${(f.data as { status: string }).status}`)).toEqual([
      "router:finished",
      "fundamentals-agent:started",
      "technicals-agent:started",
      "news-agent:started",
    ]);

    // Debate starts only after ALL THREE agents finish; evidence counts flow through.
    const t = session.handle({
      node: "technicals-agent",
      update: update({ evidence: [evidence("T1"), evidence("T2")] }),
    });
    expect(t).toHaveLength(1);
    expect(t[0]?.data).toMatchObject({ node: "technicals-agent", status: "finished", evidenceAdded: 2 });
    session.handle({ node: "fundamentals-agent", update: update({ fundamentals: null }) });
    const third = session.handle({ node: "news-agent", update: update({ sentiment: null }) });
    expect(third.at(-1)?.data).toMatchObject({ node: "debate", status: "started" });

    // Debate finished → synthesis starts.
    const afterDebate = session.handle({ node: "debate", update: update({ debateTranscript: [] }) });
    expect(afterDebate.at(-1)?.data).toMatchObject({ node: "synthesis", status: "started" });

    // Citation-gate rejection: retrying, then synthesis restarts.
    const retry = session.handle({
      node: "synthesis",
      update: update({ briefAttempts: 1, briefProblems: ["claim 2 cites unknown id F9"] }),
    });
    expect(retry[0]?.data).toMatchObject({ node: "synthesis", status: "retrying" });
    expect((retry[0]?.data as { detail: string }).detail).toContain("F9");
    expect(retry.at(-1)?.data).toMatchObject({ node: "synthesis", status: "started" });

    // Accepted brief → terminal frame carries the brief + accumulated evidence.
    session.handle({ node: "synthesis", update: update({ brief }) });
    const terminal = session.finish();
    expect(terminal.event).toBe("brief");
    expect(terminal.data).toEqual({ brief, evidence: [evidence("T1"), evidence("T2")] });
  });

  it("emits a clean error frame (missing-key rejection mid-stream)", () => {
    const session = new ResearchSseSession();
    const frame = session.error(new Error("ANTHROPIC_API_KEY missing — add it to .env"));
    expect(frame).toEqual({
      event: "error",
      data: { message: "ANTHROPIC_API_KEY missing — add it to .env" },
    });
  });

  it("finishes with an error frame when no brief was accepted", () => {
    const terminal = new ResearchSseSession().finish();
    expect(terminal.event).toBe("error");
    expect((terminal.data as { message: string }).message).toContain("without an accepted brief");
  });
});

describe("searchTickers", () => {
  const universe: Constituent[] = [
    { ticker: "NVDA", name: "Nvidia" },
    { ticker: "AAPL", name: "Apple Inc." },
    { ticker: "APP", name: "AppLovin" },
    { ticker: "A", name: "Agilent Technologies" },
    { ticker: "GOOGL", name: "Alphabet Inc. (Class A)" },
  ];

  it("ranks exact ticker over prefix over name substring", () => {
    expect(searchTickers(universe, "a").map((c) => c.ticker)).toEqual([
      "A", // exact
      "AAPL", // prefix (universe order)
      "APP",
      "NVDA", // name contains "a" — Nvidia before Alphabet (universe order)
      "GOOGL",
    ]);
    expect(searchTickers(universe, "apple").map((c) => c.ticker)).toEqual(["AAPL"]);
  });

  it("is case-insensitive, respects limit, and returns [] for a blank query", () => {
    expect(searchTickers(universe, "aApL")[0]?.ticker).toBe("AAPL");
    expect(searchTickers(universe, "a", 2)).toHaveLength(2);
    expect(searchTickers(universe, "  ")).toEqual([]);
  });
});

describe("fetchPriceHistory", () => {
  it("downsamples daily bars into aggregated candles", async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    await conn.run(
      "CREATE TABLE prices (ticker VARCHAR, date DATE, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, volume BIGINT)",
    );
    // 30 synthetic bars: close = 100 + day, high = close + 1, low = close - 1.
    await conn.run(`INSERT INTO prices
      SELECT 'TEST', DATE '2024-01-01' + INTERVAL (i) DAY,
             100 + i, 101 + i, 99 + i, 100 + i, 1000
      FROM range(30) t(i)`);

    const history = await fetchPriceHistory(conn, "TEST", "max", 5);
    expect(history).not.toBeNull();
    expect(history?.sourceBars).toBe(30);
    expect(history?.candles).toHaveLength(5);
    // First bucket = days 0-5: open of first day, close of last, extremes, summed volume.
    const first = history?.candles[0];
    expect(first).toEqual({
      date: "2024-01-06",
      open: 100,
      high: 106,
      low: 99,
      close: 105,
      volume: 6000,
    });
    // Last candle ends on the final bar.
    expect(history?.candles.at(-1)?.date).toBe("2024-01-30");
    expect(history?.candles.at(-1)?.close).toBe(129);

    expect(await fetchPriceHistory(conn, "NOPE", "max", 5)).toBeNull();
  });

  it("clamps chart resolution", () => {
    expect(clampPoints(undefined)).toBe(500);
    expect(clampPoints("50")).toBe(50);
    expect(clampPoints(0)).toBe(10);
    expect(clampPoints(99999)).toBe(2000);
    expect(clampPoints("garbage")).toBe(500);
  });
});
