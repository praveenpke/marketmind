/**
 * Unit tests for the fundamentals agent's LLM-adjacent plumbing. The LLM is
 * never called (no key in this environment): the extraction schemas and the
 * report assembly are exercised with synthetic objects instead.
 */
import { describe, expect, it } from "vitest";
import { FundamentalsReportSchema, type FilingRef } from "@marketmind/shared";
import {
  EMPTY_NARRATIVES,
  MdaExtractionSchema,
  RiskDeltaExtractionSchema,
  buildFundamentalsReport,
  mdaPrompt,
  riskDeltaPrompt,
  type FundamentalsEvidence,
} from "./fundamentals.js";

const currentTenK: FilingRef = {
  form: "10-K",
  accessionNumber: "0000320193-24-000123",
  filingDate: "2024-11-01",
  reportDate: "2024-09-28",
  primaryDocument: "aapl-20240928.htm",
  url: "https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/aapl-20240928.htm",
};

const previousTenK: FilingRef = {
  form: "10-K",
  accessionNumber: "0000320193-23-000106",
  filingDate: "2023-11-03",
  reportDate: "2023-09-30",
  primaryDocument: "aapl-20230930.htm",
  url: "https://www.sec.gov/Archives/edgar/data/320193/000032019323000106/aapl-20230930.htm",
};

const citation = {
  type: "filing" as const,
  accessionNumber: currentTenK.accessionNumber,
  url: currentTenK.url,
  snippet: "us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax = $391,035,000,000",
};

const evidence: FundamentalsEvidence = {
  ticker: "AAPL",
  cik: "0000320193",
  entityName: "Apple Inc.",
  latestTenK: currentTenK,
  latestTenQ: null,
  previousTenK,
  annualRevenue: [
    {
      fiscalYear: 2024,
      periodStart: "2023-10-01",
      periodEnd: "2024-09-28",
      valueUsd: 391_035_000_000,
      source: citation,
    },
  ],
  margins: { fiscalYear: 2024, gross: { value: 0.46, source: citation }, operating: null, net: null },
  debt: {
    asOf: "2024-09-28",
    longTermDebtUsd: { value: 95e9, source: citation },
    totalLiabilitiesUsd: null,
    stockholdersEquityUsd: null,
    debtToEquity: null,
  },
  riskFactors: {
    current: { text: "Item 1A. Risk Factors — supply chain concentration in Asia.", filing: currentTenK },
    previous: { text: "Item 1A. Risk Factors — prior year risks.", filing: previousTenK },
  },
  mdAndA: { text: "Item 7. MD&A — revenue grew on Services strength.", filing: currentTenK },
};

describe("LLM extraction schemas", () => {
  it("accept the structured output shape the prompts request", () => {
    const deltas = RiskDeltaExtractionSchema.parse({
      deltas: [
        {
          change: "new",
          topic: "AI competition",
          detail: "Added a risk about generative AI competition.",
          evidenceQuote: "new and emerging AI technologies may disrupt",
        },
      ],
    });
    expect(deltas.deltas).toHaveLength(1);

    const mda = MdaExtractionSchema.parse({
      summary: "Revenue grew on Services strength.",
      keyQuote: "Services revenue reached an all-time high",
    });
    expect(mda.keyQuote).toContain("all-time high");
  });

  it("reject an invalid change kind", () => {
    expect(() =>
      RiskDeltaExtractionSchema.parse({
        deltas: [{ change: "bigger", topic: "x", detail: "y", evidenceQuote: "z" }],
      }),
    ).toThrow();
  });
});

describe("prompt builders", () => {
  it("include both filings' text and accession numbers in the risk-delta prompt", () => {
    const prompt = riskDeltaPrompt("AAPL", evidence.riskFactors.current!, evidence.riskFactors.previous!);
    expect(prompt).toContain("supply chain concentration");
    expect(prompt).toContain("prior year risks");
    expect(prompt).toContain(currentTenK.accessionNumber);
    expect(prompt).toContain(previousTenK.accessionNumber);
  });

  it("include the MD&A text in the summarization prompt", () => {
    const prompt = mdaPrompt("AAPL", evidence.mdAndA!);
    expect(prompt).toContain("Services strength");
    expect(prompt).toContain(currentTenK.accessionNumber);
  });
});

describe("buildFundamentalsReport", () => {
  it("attaches filing citations to synthetic LLM narratives and passes the schema", () => {
    const report = buildFundamentalsReport(evidence, {
      riskDeltas: [
        { change: "new", topic: "AI competition", detail: "Added AI risk.", evidenceQuote: "AI may disrupt" },
        { change: "removed", topic: "Pandemic", detail: "Dropped COVID risk.", evidenceQuote: "COVID-19 has impacted" },
      ],
      mda: { summary: "Revenue grew on Services strength.", keyQuote: "Services set a record" },
    });

    expect(() => FundamentalsReportSchema.parse(report)).not.toThrow();
    expect(report.riskFactorDeltas).toHaveLength(2);
    // New risks cite the current 10-K; removed risks cite the previous one.
    expect(report.riskFactorDeltas[0]?.source.accessionNumber).toBe(currentTenK.accessionNumber);
    expect(report.riskFactorDeltas[1]?.source.accessionNumber).toBe(previousTenK.accessionNumber);
    expect(report.riskFactorDeltas[0]?.source.snippet).toBe("AI may disrupt");
    expect(report.mdAndASummary?.source.snippet).toBe("Services set a record");
    expect(report.annualRevenue[0]?.valueUsd).toBe(391_035_000_000);
  });

  it("falls back to detail / section text when the LLM returns empty quotes", () => {
    const report = buildFundamentalsReport(evidence, {
      riskDeltas: [{ change: "expanded", topic: "China", detail: "Expanded China risk.", evidenceQuote: "" }],
      mda: { summary: "Summary.", keyQuote: "" },
    });
    expect(report.riskFactorDeltas[0]?.source.snippet).toBe("Expanded China risk.");
    expect(report.mdAndASummary?.source.snippet).toContain("Item 7. MD&A");
  });

  it("produces a schema-valid deterministic report when the LLM stage is skipped", () => {
    const report = buildFundamentalsReport(evidence, EMPTY_NARRATIVES);
    expect(() => FundamentalsReportSchema.parse(report)).not.toThrow();
    expect(report.riskFactorDeltas).toEqual([]);
    expect(report.mdAndASummary).toBeNull();
  });
});
