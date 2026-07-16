import { describe, expect, it } from "vitest";
import { FilingCitationSchema } from "@marketmind/shared";
import { padCik, resolveCik } from "./cik.js";
import {
  extractAnnualRevenue,
  extractDebt,
  extractMargins,
  fetchCompanyFacts,
  type CompanyFacts,
  type XbrlFact,
} from "./companyfacts.js";
import { MDA_10K, RISK_FACTORS_10K, extractSection, fetchFilingText, htmlToText } from "./documents.js";
import { fetchSubmissions, filingDocumentUrl, filingIndexUrl, latestFilings, type Submissions } from "./filings.js";

const CIK_AAPL = "0000320193";

// ---------------------------------------------------------------------------
// Unit tests (synthetic fixtures — no network)
// ---------------------------------------------------------------------------

describe("padCik", () => {
  it("zero-pads numeric CIKs to 10 digits", () => {
    expect(padCik(320193)).toBe("0000320193");
    expect(padCik("789019")).toBe("0000789019");
  });
});

describe("filing URLs", () => {
  it("builds the index URL with an unpadded CIK and flattened accession", () => {
    expect(filingIndexUrl(CIK_AAPL, "0000320193-24-000123")).toBe(
      "https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/0000320193-24-000123-index.htm",
    );
  });

  it("builds the primary-document URL", () => {
    expect(filingDocumentUrl(CIK_AAPL, "0000320193-24-000123", "aapl-20240928.htm")).toBe(
      "https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/aapl-20240928.htm",
    );
  });
});

describe("latestFilings", () => {
  const subs: Submissions = {
    cik: "320193",
    name: "Apple Inc.",
    filings: {
      recent: {
        form: ["8-K", "10-Q", "10-K/A", "10-K", "10-Q", "10-K"],
        accessionNumber: [
          "0000320193-25-000001",
          "0000320193-25-000002",
          "0000320193-24-000009",
          "0000320193-24-000123",
          "0000320193-24-000081",
          "0000320193-23-000106",
        ],
        filingDate: ["2025-01-02", "2025-01-31", "2024-12-01", "2024-11-01", "2024-08-02", "2023-11-03"],
        reportDate: ["", "2024-12-28", "2024-09-28", "2024-09-28", "2024-06-29", "2023-09-30"],
        primaryDocument: ["a.htm", "q1.htm", "amend.htm", "aapl-20240928.htm", "q3.htm", "aapl-20230930.htm"],
      },
    },
  };

  it("returns newest-first exact-form matches, excluding amendments", () => {
    const tenKs = latestFilings(subs, CIK_AAPL, "10-K", 2);
    expect(tenKs.map((f) => f.accessionNumber)).toEqual([
      "0000320193-24-000123",
      "0000320193-23-000106",
    ]);
    expect(tenKs[0]?.url).toContain("/000032019324000123/aapl-20240928.htm");
    expect(tenKs[0]?.reportDate).toBe("2024-09-28");
  });

  it("maps empty reportDate to null", () => {
    const eightKs = latestFilings(subs, CIK_AAPL, "8-K", 1);
    expect(eightKs[0]?.reportDate).toBeNull();
  });
});

function fact(overrides: Partial<XbrlFact> & Pick<XbrlFact, "end" | "val" | "accn">): XbrlFact {
  return { form: "10-K", filed: "2024-11-01", ...overrides };
}

function syntheticFacts(gaap: Record<string, XbrlFact[]>): CompanyFacts {
  const tagged: CompanyFacts["facts"]["us-gaap"] = {};
  for (const [tag, entries] of Object.entries(gaap)) tagged[tag] = { units: { USD: entries } };
  return { cik: 320193, entityName: "Apple Inc.", facts: { "us-gaap": tagged } };
}

describe("extractAnnualRevenue", () => {
  it("keeps annual 10-K facts, dedupes repeats by latest filed, sorts newest first", () => {
    const facts = syntheticFacts({
      RevenueFromContractWithCustomerExcludingAssessedTax: [
        // FY2023 as originally filed and repeated in the FY2024 10-K comparative column
        fact({ start: "2022-09-25", end: "2023-09-30", val: 383_285_000_000, accn: "0000320193-23-000106", filed: "2023-11-03" }),
        fact({ start: "2022-09-25", end: "2023-09-30", val: 383_285_000_000, accn: "0000320193-24-000123", filed: "2024-11-01" }),
        fact({ start: "2023-10-01", end: "2024-09-28", val: 391_035_000_000, accn: "0000320193-24-000123", filed: "2024-11-01" }),
        // quarterly duration — must be excluded
        fact({ start: "2024-06-30", end: "2024-09-28", val: 94_930_000_000, accn: "0000320193-24-000123", filed: "2024-11-01" }),
        // 10-Q form — must be excluded
        fact({ start: "2023-10-01", end: "2024-09-28", val: 1, accn: "x", form: "10-Q" }),
      ],
    });
    const revenue = extractAnnualRevenue(facts, CIK_AAPL);
    expect(revenue).toHaveLength(2);
    expect(revenue[0]).toMatchObject({
      fiscalYear: 2024,
      periodStart: "2023-10-01",
      periodEnd: "2024-09-28",
      valueUsd: 391_035_000_000,
    });
    // FY2023 dedupe keeps the most recently filed copy
    expect(revenue[1]?.source.accessionNumber).toBe("0000320193-24-000123");
    for (const year of revenue) {
      expect(() => FilingCitationSchema.parse(year.source)).not.toThrow();
      // Snippet quotes the fact's own value and tag.
      expect(year.source.snippet).toContain(`$${year.valueUsd.toLocaleString("en-US")}`);
      expect(year.source.snippet).toContain("us-gaap:");
    }
  });

  it("prefers higher-priority tags for the same period", () => {
    const facts = syntheticFacts({
      Revenues: [fact({ start: "2023-10-01", end: "2024-09-28", val: 999, accn: "a" })],
      RevenueFromContractWithCustomerExcludingAssessedTax: [
        fact({ start: "2023-10-01", end: "2024-09-28", val: 391, accn: "b" }),
      ],
    });
    expect(extractAnnualRevenue(facts, CIK_AAPL)[0]?.valueUsd).toBe(391);
  });
});

describe("extractMargins", () => {
  const revenueFact = fact({ start: "2023-10-01", end: "2024-09-28", val: 400e9, accn: "acc-1" });

  it("computes gross/operating/net margins for the latest revenue period", () => {
    const facts = syntheticFacts({
      RevenueFromContractWithCustomerExcludingAssessedTax: [revenueFact],
      GrossProfit: [fact({ start: "2023-10-01", end: "2024-09-28", val: 180e9, accn: "acc-1" })],
      OperatingIncomeLoss: [fact({ start: "2023-10-01", end: "2024-09-28", val: 120e9, accn: "acc-1" })],
      NetIncomeLoss: [fact({ start: "2023-10-01", end: "2024-09-28", val: 100e9, accn: "acc-1" })],
    });
    const revenue = extractAnnualRevenue(facts, CIK_AAPL);
    const margins = extractMargins(facts, CIK_AAPL, revenue);
    expect(margins.fiscalYear).toBe(2024);
    expect(margins.gross?.value).toBeCloseTo(0.45);
    expect(margins.operating?.value).toBeCloseTo(0.3);
    expect(margins.net?.value).toBeCloseTo(0.25);
    expect(margins.net?.source.snippet).toContain("net margin 25.0%");
  });

  it("falls back to revenue minus cost of revenue when GrossProfit is missing", () => {
    const facts = syntheticFacts({
      RevenueFromContractWithCustomerExcludingAssessedTax: [revenueFact],
      CostOfGoodsAndServicesSold: [
        fact({ start: "2023-10-01", end: "2024-09-28", val: 220e9, accn: "acc-1" }),
      ],
    });
    const margins = extractMargins(facts, CIK_AAPL, extractAnnualRevenue(facts, CIK_AAPL));
    expect(margins.gross?.value).toBeCloseTo(0.45);
    expect(margins.operating).toBeNull();
  });

  it("returns nulls when there is no revenue", () => {
    const margins = extractMargins(syntheticFacts({}), CIK_AAPL, []);
    expect(margins).toEqual({ fiscalYear: null, gross: null, operating: null, net: null });
  });
});

describe("extractDebt", () => {
  it("sums noncurrent + current long-term debt at the same date and computes D/E", () => {
    const facts = syntheticFacts({
      LongTermDebtNoncurrent: [fact({ end: "2024-09-28", val: 85e9, accn: "acc-1" })],
      LongTermDebtCurrent: [fact({ end: "2024-09-28", val: 10e9, accn: "acc-1" })],
      Liabilities: [fact({ end: "2024-09-28", val: 308e9, accn: "acc-1" })],
      StockholdersEquity: [fact({ end: "2024-09-28", val: 57e9, accn: "acc-1" })],
    });
    const debt = extractDebt(facts, CIK_AAPL);
    expect(debt.asOf).toBe("2024-09-28");
    expect(debt.longTermDebtUsd?.value).toBe(95e9);
    expect(debt.longTermDebtUsd?.source.snippet).toContain("LongTermDebtNoncurrent");
    expect(debt.totalLiabilitiesUsd?.value).toBe(308e9);
    expect(debt.debtToEquity).toBeCloseTo(95 / 57);
  });

  it("prefers the combined LongTermDebt tag and newer balance-sheet dates", () => {
    const facts = syntheticFacts({
      LongTermDebt: [
        fact({ end: "2024-09-28", val: 95e9, accn: "acc-1" }),
        fact({ end: "2024-12-28", val: 90e9, accn: "acc-2", form: "10-Q", filed: "2025-01-31" }),
      ],
    });
    const debt = extractDebt(facts, CIK_AAPL);
    expect(debt.longTermDebtUsd?.value).toBe(90e9);
    expect(debt.asOf).toBe("2024-12-28");
    expect(debt.debtToEquity).toBeNull(); // no equity fact
  });
});

describe("htmlToText", () => {
  it("strips tags, scripts, and entities and collapses whitespace", () => {
    const html =
      "<html><head><style>p{color:red}</style><script>var x=1;</script></head>" +
      "<body><p>Item&nbsp;1A.&#160;<b>Risk</b> Factors &amp; more&#8217;s</p></body></html>";
    expect(htmlToText(html)).toBe("Item 1A. Risk Factors & more's");
  });
});

describe("extractSection", () => {
  it("skips the short TOC mention and returns the real section up to the end heading", () => {
    const risk = "The Company's business faces many risks. ".repeat(60); // > 1000 chars
    const text =
      "Table of Contents Item 1A. Risk Factors 5 Item 1B. Unresolved Staff Comments 30 " +
      `Part I Item 1A. Risk Factors ${risk} Item 1B. Unresolved Staff Comments None.`;
    const section = extractSection(text, RISK_FACTORS_10K, { minLength: 500 });
    expect(section).not.toBeNull();
    expect(section).toContain("faces many risks");
    expect(section).not.toContain("Unresolved Staff Comments");
  });

  it("anchors the MD&A heading to its title and stops at Item 7A", () => {
    const body = "Net sales increased due to services growth. ".repeat(30);
    const text =
      "see Part II, Item 7, \"Management's Discussion and Analysis\" for details ... " +
      `Item 7. Management's Discussion and Analysis of Financial Condition ${body} ` +
      "Item 7A. Quantitative and Qualitative Disclosures About Market Risk None.";
    const section = extractSection(text, MDA_10K, { minLength: 500 });
    expect(section).not.toBeNull();
    expect(section?.startsWith("Item 7. Management's Discussion")).toBe(true);
    expect(section).not.toContain("Market Risk");
  });

  it("does not treat a mid-sentence cross-reference as the section heading", () => {
    const body = "Real risk content here. ".repeat(60);
    const text =
      "Forward-looking statements are described in Item 1A of this Form 10-K under the heading " +
      `"Risk Factors." ... Item 1A. Risk Factors ${body} Item 1B. Unresolved Staff Comments None.`;
    const section = extractSection(text, RISK_FACTORS_10K, { minLength: 500 });
    expect(section?.startsWith("Item 1A. Risk Factors")).toBe(true);
    expect(section).not.toContain("Forward-looking");
  });

  it("ignores unterminated cross-references later in the document", () => {
    const risk = "Real risk factor content. ".repeat(60);
    const tail = "as discussed in Item 1A. Risk Factors above, gross margins may decline. ".repeat(40);
    const text = `Item 1A. Risk Factors ${risk} Item 1B. Unresolved Staff Comments ... MD&A ${tail}`;
    const section = extractSection(text, RISK_FACTORS_10K, { minLength: 500 });
    expect(section).toContain("Real risk factor content");
    expect(section).not.toContain("gross margins may decline");
  });

  it("returns null when the section is absent", () => {
    expect(extractSection("nothing to see here", RISK_FACTORS_10K)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Live EDGAR integration (real network — one of the spec's high-risk seams)
// ---------------------------------------------------------------------------

describe("EDGAR live integration", () => {
  it("resolves AAPL and MSFT tickers to their well-known CIKs", { timeout: 60_000 }, async () => {
    const aapl = await resolveCik("AAPL");
    expect(aapl.cik).toBe("0000320193");
    expect(aapl.title).toMatch(/apple/i);
    const msft = await resolveCik("MSFT");
    expect(msft.cik).toBe("0000789019");
  });

  it("rejects a non-filer ticker with a clear error", { timeout: 60_000 }, async () => {
    await expect(resolveCik("ZZZZZZZZ")).rejects.toThrow(/not found in SEC company_tickers/);
  });

  it(
    "fetches AAPL submissions and finds real latest 10-K/10-Q metadata",
    { timeout: 60_000 },
    async () => {
      const subs = await fetchSubmissions("0000320193");
      const [tenK] = latestFilings(subs, "0000320193", "10-K", 1);
      const [tenQ] = latestFilings(subs, "0000320193", "10-Q", 1);
      expect(tenK).toBeDefined();
      expect(tenK?.accessionNumber).toMatch(/^\d{10}-\d{2}-\d{6}$/);
      expect(tenK?.url).toMatch(/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/320193\//);
      expect(tenQ?.form).toBe("10-Q");
    },
  );

  it(
    "parses real AAPL company facts: annual revenue exists with valid citations",
    { timeout: 120_000 },
    async () => {
      const facts = await fetchCompanyFacts("0000320193");
      expect(facts.entityName).toMatch(/apple/i);

      const revenue = extractAnnualRevenue(facts, "0000320193");
      expect(revenue.length).toBeGreaterThanOrEqual(3);
      // Apple's annual revenue has been > $300B since FY2021.
      expect(revenue[0]?.valueUsd).toBeGreaterThan(300e9);
      for (const year of revenue) {
        expect(year.valueUsd).toBeGreaterThan(1e9);
        const citation = FilingCitationSchema.parse(year.source);
        expect(citation.url).toMatch(/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/320193\//);
        expect(citation.snippet).toContain("us-gaap:");
      }

      const margins = extractMargins(facts, "0000320193", revenue);
      expect(margins.net?.value).toBeGreaterThan(0.1);
      expect(margins.net?.value).toBeLessThan(0.6);
      expect(margins.gross?.value).toBeGreaterThan(0.3);

      const debt = extractDebt(facts, "0000320193");
      expect(debt.longTermDebtUsd?.value).toBeGreaterThan(10e9);
      expect(debt.stockholdersEquityUsd?.value).toBeGreaterThan(10e9);
      if (debt.longTermDebtUsd) FilingCitationSchema.parse(debt.longTermDebtUsd.source);
    },
  );

  it(
    "parses real MSFT company facts: annual revenue exists with valid citations",
    { timeout: 120_000 },
    async () => {
      const facts = await fetchCompanyFacts("0000789019");
      const revenue = extractAnnualRevenue(facts, "0000789019");
      expect(revenue.length).toBeGreaterThanOrEqual(3);
      // Microsoft's annual revenue has been > $150B since FY2021.
      expect(revenue[0]?.valueUsd).toBeGreaterThan(150e9);
      for (const year of revenue) FilingCitationSchema.parse(year.source);
    },
  );

  it(
    "extracts Risk Factors and MD&A sections from the real AAPL 10-K document",
    { timeout: 120_000 },
    async () => {
      const subs = await fetchSubmissions("0000320193");
      const [tenK] = latestFilings(subs, "0000320193", "10-K", 1);
      expect(tenK).toBeDefined();
      const text = await fetchFilingText(tenK!);
      expect(text.length).toBeGreaterThan(50_000);

      const risk = extractSection(text, RISK_FACTORS_10K);
      expect(risk).not.toBeNull();
      expect(risk!.length).toBeGreaterThan(5_000);
      expect(risk!).toMatch(/risk/i);

      const mda = extractSection(text, MDA_10K);
      expect(mda).not.toBeNull();
      expect(mda!.length).toBeGreaterThan(3_000);
    },
  );
});
