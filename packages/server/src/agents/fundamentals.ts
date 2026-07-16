/**
 * Fundamentals agent — SEC EDGAR evidence for the research pipeline.
 *
 * Two cleanly separated stages:
 *   1. Deterministic fetch/parse (edgar/*): CIK resolution, latest 10-K/10-Q
 *      metadata, XBRL revenue/margins/debt, and Risk Factors + MD&A section
 *      text from the filing document. No LLM involved.
 *   2. LLM extraction (haiku via the shared llm.ts client): year-over-year
 *      risk-factor deltas between the two latest 10-Ks, and an MD&A summary.
 *
 * Every extracted fact carries a { source: { accessionNumber, url, snippet } }
 * filing citation from the shared Citation schema.
 */
import { z } from "zod";
import {
  FundamentalsReportSchema,
  RiskFactorChangeSchema,
  type AnnualRevenue,
  type FilingRef,
  type FundamentalsReport,
  type RiskFactorDelta,
} from "@marketmind/shared";
import { resolveCik } from "../edgar/cik.js";
import {
  extractAnnualRevenue,
  extractDebt,
  extractMargins,
  fetchCompanyFacts,
  filterFactsAsOf,
} from "../edgar/companyfacts.js";
import {
  MDA_10K,
  RISK_FACTORS_10K,
  extractSection,
  fetchFilingText,
} from "../edgar/documents.js";
import { fetchSubmissions, latestFilings } from "../edgar/filings.js";
import { getModel } from "../llm.js";

const TICKER_RE = /^[A-Z0-9.\-]{1,10}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Section text is truncated to this many characters before prompting. */
const MAX_SECTION_CHARS = 40_000;

// ---------------------------------------------------------------------------
// Stage 1: deterministic evidence gathering (live-verifiable, keyless)
// ---------------------------------------------------------------------------

export interface SectionEvidence {
  text: string;
  filing: FilingRef;
}

export interface FundamentalsEvidence {
  ticker: string;
  cik: string;
  entityName: string;
  latestTenK: FilingRef | null;
  latestTenQ: FilingRef | null;
  previousTenK: FilingRef | null;
  annualRevenue: AnnualRevenue[];
  margins: FundamentalsReport["margins"];
  debt: FundamentalsReport["debt"];
  riskFactors: { current: SectionEvidence | null; previous: SectionEvidence | null };
  mdAndA: SectionEvidence | null;
}

/**
 * Fetch and parse everything deterministic from EDGAR for a ticker: filing
 * metadata, XBRL facts, and the Risk Factors / MD&A section text of the two
 * latest 10-Ks. Requests are throttled globally by the EDGAR client.
 *
 * `asOf` (YYYY-MM-DD) restricts the view to filings and XBRL facts FILED on
 * or before that date — point-in-time mode for the backtest seeder. EDGAR's
 * submissions and companyfacts APIs are cumulative archives, so filtering by
 * filing date reconstructs exactly what was public on that day.
 */
export async function gatherFundamentalsEvidence(
  rawTicker: string,
  asOf?: string,
): Promise<FundamentalsEvidence> {
  const ticker = rawTicker.trim().toUpperCase();
  if (!TICKER_RE.test(ticker)) {
    throw new Error(
      `Invalid ticker "${rawTicker}" — expected 1-10 characters from A-Z, 0-9, "." or "-".`,
    );
  }
  if (asOf !== undefined && !DATE_RE.test(asOf)) {
    throw new Error(`Invalid as-of date "${asOf}" — expected YYYY-MM-DD.`);
  }

  const { cik, title } = await resolveCik(ticker);
  const subs = await fetchSubmissions(cik);
  const allFacts = await fetchCompanyFacts(cik);
  const facts = asOf !== undefined ? filterFactsAsOf(allFacts, asOf) : allFacts;

  const tenKs = latestFilings(subs, cik, "10-K", 2, asOf);
  const latestTenK = tenKs[0] ?? null;
  const previousTenK = tenKs[1] ?? null;
  const latestTenQ = latestFilings(subs, cik, "10-Q", 1, asOf)[0] ?? null;

  const annualRevenue = extractAnnualRevenue(facts, cik);
  const margins = extractMargins(facts, cik, annualRevenue);
  const debt = extractDebt(facts, cik);

  let currentRisk: SectionEvidence | null = null;
  let previousRisk: SectionEvidence | null = null;
  let mdAndA: SectionEvidence | null = null;

  if (latestTenK) {
    const text = await fetchFilingText(latestTenK);
    const risk = extractSection(text, RISK_FACTORS_10K);
    if (risk) currentRisk = { text: risk, filing: latestTenK };
    const mda = extractSection(text, MDA_10K);
    if (mda) mdAndA = { text: mda, filing: latestTenK };
  }
  // The previous 10-K is only needed to diff risk factors.
  if (previousTenK && currentRisk) {
    const prevText = await fetchFilingText(previousTenK);
    const risk = extractSection(prevText, RISK_FACTORS_10K);
    if (risk) previousRisk = { text: risk, filing: previousTenK };
  }

  return {
    ticker,
    cik,
    entityName: facts.entityName || title,
    latestTenK,
    latestTenQ,
    previousTenK,
    annualRevenue,
    margins,
    debt,
    riskFactors: { current: currentRisk, previous: previousRisk },
    mdAndA,
  };
}

// ---------------------------------------------------------------------------
// Stage 2: LLM extraction (haiku via the shared client — needs ANTHROPIC_API_KEY)
// ---------------------------------------------------------------------------

/** Structured output the risk-delta extraction prompt asks haiku for. */
export const RiskDeltaExtractionSchema = z.object({
  deltas: z
    .array(
      z.object({
        change: RiskFactorChangeSchema,
        topic: z.string().min(1).describe("Short label for the risk area, e.g. 'China supply chain'"),
        detail: z
          .string()
          .min(1)
          .describe("One-two sentences on what changed between the two filings"),
        evidenceQuote: z
          .string()
          .describe(
            "Short verbatim quote supporting the delta — from the CURRENT filing, " +
              "or from the PREVIOUS filing when change is 'removed'",
          ),
      }),
    )
    .max(8)
    .describe("The most material year-over-year risk-factor changes"),
});

/** Structured output the MD&A summarization prompt asks haiku for. */
export const MdaExtractionSchema = z.object({
  summary: z
    .string()
    .min(1)
    .describe("4-6 sentence summary: revenue drivers, margin trends, liquidity, outlook"),
  keyQuote: z
    .string()
    .describe("Short verbatim quote from the MD&A capturing the most important point"),
});

export interface FundamentalsNarratives {
  riskDeltas: z.infer<typeof RiskDeltaExtractionSchema>["deltas"];
  mda: z.infer<typeof MdaExtractionSchema> | null;
}

/** Narratives used when the LLM step is skipped (keyless verification). */
export const EMPTY_NARRATIVES: FundamentalsNarratives = { riskDeltas: [], mda: null };

function clip(text: string): string {
  return text.length > MAX_SECTION_CHARS ? `${text.slice(0, MAX_SECTION_CHARS)} …[truncated]` : text;
}

export function riskDeltaPrompt(
  ticker: string,
  current: SectionEvidence,
  previous: SectionEvidence,
): string {
  return [
    `You are an equity research analyst. Compare the Risk Factors (Item 1A) sections of ${ticker}'s`,
    `two most recent 10-K filings and extract the material year-over-year changes only —`,
    `risks that are new, removed, expanded, reduced, or substantively reworded.`,
    `Ignore boilerplate that is unchanged. Quote evidence verbatim.`,
    ``,
    `=== PREVIOUS 10-K (filed ${previous.filing.filingDate}, accession ${previous.filing.accessionNumber}) ===`,
    clip(previous.text),
    ``,
    `=== CURRENT 10-K (filed ${current.filing.filingDate}, accession ${current.filing.accessionNumber}) ===`,
    clip(current.text),
  ].join("\n");
}

export function mdaPrompt(ticker: string, mdAndA: SectionEvidence): string {
  return [
    `You are an equity research analyst. Summarize the Management's Discussion and Analysis`,
    `(Item 7) section of ${ticker}'s latest 10-K (filed ${mdAndA.filing.filingDate},`,
    `accession ${mdAndA.filing.accessionNumber}). Focus on revenue drivers, margin trends,`,
    `liquidity/capital allocation, and management's outlook. Quote the key point verbatim.`,
    ``,
    `=== MD&A ===`,
    clip(mdAndA.text),
  ].join("\n");
}

/**
 * Run the LLM extraction stage (haiku, per-node routing in llm.ts). Throws
 * "ANTHROPIC_API_KEY missing — add it to .env" when the key is absent.
 */
export async function extractNarratives(
  evidence: FundamentalsEvidence,
): Promise<FundamentalsNarratives> {
  const model = getModel("extraction");

  let riskDeltas: FundamentalsNarratives["riskDeltas"] = [];
  const { current, previous } = evidence.riskFactors;
  if (current && previous) {
    const extractor = model.withStructuredOutput(RiskDeltaExtractionSchema, {
      name: "risk_factor_deltas",
    });
    const result = await extractor.invoke(riskDeltaPrompt(evidence.ticker, current, previous));
    riskDeltas = result.deltas;
  }

  let mda: FundamentalsNarratives["mda"] = null;
  if (evidence.mdAndA) {
    const summarizer = model.withStructuredOutput(MdaExtractionSchema, { name: "mda_summary" });
    mda = await summarizer.invoke(mdaPrompt(evidence.ticker, evidence.mdAndA));
  }

  return { riskDeltas, mda };
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

/**
 * Combine deterministic evidence and LLM narratives into the final report,
 * attaching filing citations to every narrative fact. Pure — unit-testable
 * with synthetic narratives (no LLM call).
 */
export function buildFundamentalsReport(
  evidence: FundamentalsEvidence,
  narratives: FundamentalsNarratives,
): FundamentalsReport {
  const currentFiling = evidence.riskFactors.current?.filing ?? evidence.latestTenK;
  const previousFiling = evidence.riskFactors.previous?.filing ?? evidence.previousTenK;

  const riskFactorDeltas: RiskFactorDelta[] = [];
  for (const delta of narratives.riskDeltas) {
    // A removed risk only exists in the previous filing — cite it there.
    const filing = delta.change === "removed" && previousFiling ? previousFiling : currentFiling;
    if (!filing) continue;
    riskFactorDeltas.push({
      change: delta.change,
      topic: delta.topic,
      detail: delta.detail,
      source: {
        type: "filing",
        accessionNumber: filing.accessionNumber,
        url: filing.url,
        snippet: (delta.evidenceQuote || delta.detail).slice(0, 600),
      },
    });
  }

  let mdAndASummary: FundamentalsReport["mdAndASummary"] = null;
  if (narratives.mda && evidence.mdAndA) {
    mdAndASummary = {
      summary: narratives.mda.summary,
      source: {
        type: "filing",
        accessionNumber: evidence.mdAndA.filing.accessionNumber,
        url: evidence.mdAndA.filing.url,
        snippet: (narratives.mda.keyQuote || evidence.mdAndA.text.slice(0, 300)).slice(0, 600),
      },
    };
  }

  return FundamentalsReportSchema.parse({
    ticker: evidence.ticker,
    cik: evidence.cik,
    entityName: evidence.entityName,
    latestTenK: evidence.latestTenK,
    latestTenQ: evidence.latestTenQ,
    annualRevenue: evidence.annualRevenue,
    margins: evidence.margins,
    debt: evidence.debt,
    riskFactorDeltas,
    mdAndASummary,
  });
}

export interface FundamentalsOptions {
  /**
   * Skip the LLM narrative stage (risk-factor deltas + MD&A summary) and
   * return deterministic XBRL facts only — for keyless smoke verification.
   * The LangGraph pipeline leaves this unset.
   */
  skipLlm?: boolean;
  /**
   * Point-in-time cutoff (YYYY-MM-DD): only filings/facts FILED on or before
   * this date are visible. Used by the backtest seeder; live runs leave unset.
   */
  asOf?: string;
}

/**
 * Full fundamentals agent, LangGraph-node compatible: the pipeline's
 * fundamentals node calls `computeFundamentals(state.ticker)`.
 */
export async function computeFundamentals(
  rawTicker: string,
  options: FundamentalsOptions = {},
): Promise<FundamentalsReport> {
  const evidence = await gatherFundamentalsEvidence(rawTicker, options.asOf);
  const narratives = options.skipLlm ? EMPTY_NARRATIVES : await extractNarratives(evidence);
  return buildFundamentalsReport(evidence, narratives);
}
