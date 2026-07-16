/**
 * Brief persistence round-trip against in-memory DuckDB (synthetic briefs).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import type { EvidenceItem, ResearchBrief } from "@marketmind/shared";
import { ensureBriefsTable, insertBrief, latestBriefs } from "./briefs.js";

const mkBrief = (ticker: string): ResearchBrief => ({
  ticker,
  question: `Is ${ticker} attractive?`,
  thesis: "Momentum and margins both point up.",
  keyRisks: ["valuation", "concentration"],
  verdict: { label: "bullish", confidence: 0.65 },
  claims: [{ claim: "1y return is strong", evidenceIds: ["T1"] }],
});

const mkEvidence: EvidenceItem[] = [
  {
    id: "T1",
    kind: "technicals",
    statement: "1-year return +56.6%",
    citation: {
      type: "price-series",
      sql: "SELECT 1",
      dateRange: { start: "2025-07-15", end: "2026-07-15" },
    },
  },
];

describe("briefs store", () => {
  let conn: DuckDBConnection;

  beforeAll(async () => {
    const instance = await DuckDBInstance.create(":memory:");
    conn = await instance.connect();
    await ensureBriefsTable(conn);
    await ensureBriefsTable(conn); // idempotent
  });

  it("inserts and reads back a schema-valid stored brief", async () => {
    const id = await insertBrief(conn, { brief: mkBrief("AAPL"), evidence: mkEvidence });
    expect(id).toBeGreaterThan(0);

    const rows = await latestBriefs(conn);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id,
      ticker: "AAPL",
      brief: mkBrief("AAPL"),
      evidence: mkEvidence,
    });
    // Live runs default as_of to today.
    expect(rows[0]?.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(rows[0]?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("supports point-in-time asOf, ticker filter, ordering and limit", async () => {
    await insertBrief(conn, { brief: mkBrief("MSFT"), evidence: mkEvidence, asOf: "2020-05-01" });
    const newest = await insertBrief(conn, { brief: mkBrief("MSFT"), evidence: mkEvidence });

    const msft = await latestBriefs(conn, { ticker: "MSFT" });
    expect(msft.map((b) => b.ticker)).toEqual(["MSFT", "MSFT"]);
    expect(msft[0]?.id).toBe(newest); // newest first
    expect(msft.some((b) => b.asOf === "2020-05-01")).toBe(true);

    expect(await latestBriefs(conn, { limit: 1 })).toHaveLength(1);
    expect(await latestBriefs(conn, { ticker: "NVDA" })).toEqual([]);
  });
});
