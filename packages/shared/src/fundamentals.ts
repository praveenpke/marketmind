import { z } from "zod";
import { FilingCitationSchema } from "./citations.js";

const DateStringSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");

/** A numeric fact extracted from a filing, carrying its filing citation. */
export const CitedValueSchema = z.object({
  value: z.number(),
  source: FilingCitationSchema,
});

export type CitedValue = z.infer<typeof CitedValueSchema>;

/** Metadata for one EDGAR filing (from the submissions API). */
export const FilingRefSchema = z.object({
  /** Exact form type, e.g. "10-K" or "10-Q" (amendments excluded). */
  form: z.string().min(1),
  accessionNumber: z.string().min(1),
  filingDate: DateStringSchema,
  /** Period-of-report date; null when EDGAR omits it. */
  reportDate: DateStringSchema.nullable(),
  primaryDocument: z.string().min(1),
  /** Direct URL of the primary filing document on sec.gov. */
  url: z.url(),
});

export type FilingRef = z.infer<typeof FilingRefSchema>;

/** One fiscal year of revenue from XBRL company facts, with citation. */
export const AnnualRevenueSchema = z.object({
  /** Calendar year the fiscal period ends in (AAPL FY2024 ends 2024-09-28). */
  fiscalYear: z.number().int(),
  periodStart: DateStringSchema,
  periodEnd: DateStringSchema,
  valueUsd: z.number(),
  source: FilingCitationSchema,
});

export type AnnualRevenue = z.infer<typeof AnnualRevenueSchema>;

export const RiskFactorChangeSchema = z.enum([
  "new",
  "removed",
  "expanded",
  "reduced",
  "reworded",
]);

export type RiskFactorChange = z.infer<typeof RiskFactorChangeSchema>;

/** An LLM-extracted year-over-year change in the 10-K risk factors. */
export const RiskFactorDeltaSchema = z.object({
  change: RiskFactorChangeSchema,
  /** Short label for the risk area, e.g. "China supply chain". */
  topic: z.string().min(1),
  /** One-two sentences describing what changed between filings. */
  detail: z.string().min(1),
  source: FilingCitationSchema,
});

export type RiskFactorDelta = z.infer<typeof RiskFactorDeltaSchema>;

/**
 * Output of the fundamentals agent. The numeric facts (revenue, margins,
 * debt) are deterministic XBRL parses; riskFactorDeltas and mdAndASummary
 * are LLM extractions. Every fact carries a { source } filing citation.
 */
export const FundamentalsReportSchema = z.object({
  ticker: z.string().min(1),
  /** Zero-padded 10-digit SEC CIK. */
  cik: z.string().regex(/^\d{10}$/),
  entityName: z.string().min(1),
  latestTenK: FilingRefSchema.nullable(),
  latestTenQ: FilingRefSchema.nullable(),
  /** Most recent fiscal years first (up to 4). */
  annualRevenue: z.array(AnnualRevenueSchema),
  /** Latest-fiscal-year profitability margins as fractions (0.25 = 25%). */
  margins: z.object({
    fiscalYear: z.number().int().nullable(),
    gross: CitedValueSchema.nullable(),
    operating: CitedValueSchema.nullable(),
    net: CitedValueSchema.nullable(),
  }),
  /** Latest balance-sheet debt picture (each item cites its own filing). */
  debt: z.object({
    /** Latest balance-sheet date among the values below. */
    asOf: DateStringSchema.nullable(),
    longTermDebtUsd: CitedValueSchema.nullable(),
    totalLiabilitiesUsd: CitedValueSchema.nullable(),
    stockholdersEquityUsd: CitedValueSchema.nullable(),
    /** longTermDebt / stockholdersEquity when both share a balance-sheet date. */
    debtToEquity: z.number().nullable(),
  }),
  /**
   * Year-over-year risk-factor changes between the two latest 10-Ks.
   * Empty when the LLM step is skipped or a section could not be located.
   */
  riskFactorDeltas: z.array(RiskFactorDeltaSchema),
  /** LLM summary of the MD&A section; null when skipped/unavailable. */
  mdAndASummary: z
    .object({
      summary: z.string().min(1),
      source: FilingCitationSchema,
    })
    .nullable(),
});

export type FundamentalsReport = z.infer<typeof FundamentalsReportSchema>;
