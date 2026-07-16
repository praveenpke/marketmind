/**
 * XBRL company facts (https://data.sec.gov/api/xbrl/companyfacts/CIK##########.json):
 * deterministic extraction of revenue, margins, and debt with filing citations.
 *
 * XBRL quirks handled here:
 *   - the same fiscal-year value repeats across filings (comparative columns),
 *     so duration facts are deduplicated by period end, keeping the latest filing
 *   - companies switch revenue tags over time (AAPL moved to
 *     RevenueFromContractWithCustomerExcludingAssessedTax in 2018), so tags are
 *     tried in priority order and merged per period
 *   - `fy`/`fp` describe the *filing's* fiscal period, not the fact's, so the
 *     fiscal year is derived from the fact's own period end
 */
import type { AnnualRevenue, CitedValue, FilingCitation, FundamentalsReport } from "@marketmind/shared";
import { edgarJson } from "./client.js";
import { filingIndexUrl } from "./filings.js";

export interface XbrlFact {
  /** Present for duration facts (income statement); absent for instants (balance sheet). */
  start?: string;
  end: string;
  val: number;
  accn: string;
  fy?: number | null;
  fp?: string | null;
  form?: string;
  filed?: string;
  frame?: string;
}

export interface CompanyFacts {
  cik: number;
  entityName: string;
  facts: {
    "us-gaap"?: Record<string, { label?: string | null; units: Record<string, XbrlFact[]> }>;
  };
}

export async function fetchCompanyFacts(cik10: string): Promise<CompanyFacts> {
  return edgarJson<CompanyFacts>(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik10}.json`);
}

/**
 * Point-in-time view of the facts: keep only facts FILED on or before `asOf`
 * (YYYY-MM-DD). Facts without a `filed` date are dropped — conservative, so a
 * historical backtest-seed run can never see a number the market didn't have.
 * Pure; returns a new object.
 */
export function filterFactsAsOf(facts: CompanyFacts, asOf: string): CompanyFacts {
  const gaap = facts.facts["us-gaap"] ?? {};
  const filtered: NonNullable<CompanyFacts["facts"]["us-gaap"]> = {};
  for (const [tag, entry] of Object.entries(gaap)) {
    const units: Record<string, XbrlFact[]> = {};
    for (const [unit, factList] of Object.entries(entry.units)) {
      units[unit] = factList.filter((f) => f.filed !== undefined && f.filed <= asOf);
    }
    filtered[tag] = { label: entry.label ?? null, units };
  }
  return { cik: facts.cik, entityName: facts.entityName, facts: { "us-gaap": filtered } };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const REVENUE_TAGS = [
  "RevenueFromContractWithCustomerExcludingAssessedTax",
  "Revenues",
  "SalesRevenueNet",
  "SalesRevenueGoodsNet",
];

const COST_OF_REVENUE_TAGS = ["CostOfGoodsAndServicesSold", "CostOfRevenue", "CostOfGoodsSold"];
const EQUITY_TAGS = [
  "StockholdersEquity",
  "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
];

/** Balance-sheet instants are only taken from periodic reports. */
const INSTANT_FORMS = new Set(["10-K", "10-Q"]);

function usdFacts(facts: CompanyFacts, tag: string): XbrlFact[] {
  return facts.facts["us-gaap"]?.[tag]?.units["USD"] ?? [];
}

function fmtUsd(v: number): string {
  return `${v < 0 ? "-" : ""}$${Math.abs(v).toLocaleString("en-US")}`;
}

function daysBetween(start: string, end: string): number {
  return (Date.parse(end) - Date.parse(start)) / 86_400_000;
}

type AnnualFact = XbrlFact & { start: string };

/** A full-fiscal-year duration fact (330–400 days). */
function isAnnualDuration(f: XbrlFact): f is AnnualFact {
  if (f.start === undefined) return false;
  const days = daysBetween(f.start, f.end);
  return days > 330 && days < 400;
}

function factCitation(cik10: string, fact: XbrlFact, snippet: string): FilingCitation {
  return {
    type: "filing",
    accessionNumber: fact.accn,
    url: filingIndexUrl(cik10, fact.accn),
    snippet,
  };
}

// ---------------------------------------------------------------------------
// Revenue
// ---------------------------------------------------------------------------

/**
 * Last `count` fiscal years of revenue, newest first. Only 10-K facts with a
 * ~1-year duration qualify; per fiscal period the highest-priority tag wins,
 * and within a tag the most recently filed value wins.
 */
export function extractAnnualRevenue(
  facts: CompanyFacts,
  cik10: string,
  count = 4,
): AnnualRevenue[] {
  const byEnd = new Map<string, { priority: number; tag: string; fact: AnnualFact }>();
  REVENUE_TAGS.forEach((tag, priority) => {
    for (const fact of usdFacts(facts, tag)) {
      if (fact.form !== "10-K" || !isAnnualDuration(fact)) continue;
      const existing = byEnd.get(fact.end);
      if (existing) {
        if (existing.priority < priority) continue;
        if (existing.priority === priority && (existing.fact.filed ?? "") >= (fact.filed ?? "")) {
          continue;
        }
      }
      byEnd.set(fact.end, { priority, tag, fact });
    }
  });

  return [...byEnd.values()]
    .sort((a, b) => b.fact.end.localeCompare(a.fact.end))
    .slice(0, count)
    .map(({ tag, fact }) => ({
      fiscalYear: Number(fact.end.slice(0, 4)),
      periodStart: fact.start,
      periodEnd: fact.end,
      valueUsd: fact.val,
      source: factCitation(
        cik10,
        fact,
        `us-gaap:${tag} = ${fmtUsd(fact.val)} for fiscal year ${fact.start} → ${fact.end} ` +
          `(form 10-K, accession ${fact.accn})`,
      ),
    }));
}

// ---------------------------------------------------------------------------
// Margins
// ---------------------------------------------------------------------------

interface TaggedFact {
  tag: string;
  fact: XbrlFact;
}

/** Latest-filed fact of the first tag that covers exactly [start, end]. */
function findForPeriod(
  facts: CompanyFacts,
  tags: string[],
  start: string,
  end: string,
): TaggedFact | null {
  for (const tag of tags) {
    let best: XbrlFact | null = null;
    for (const f of usdFacts(facts, tag)) {
      if (f.start !== start || f.end !== end) continue;
      if (!best || (f.filed ?? "") > (best.filed ?? "")) best = f;
    }
    if (best) return { tag, fact: best };
  }
  return null;
}

/**
 * Gross/operating/net margins for the most recent fiscal year in
 * `annualRevenue`. Gross margin falls back to (revenue − cost of revenue)
 * when the issuer doesn't tag GrossProfit directly.
 */
export function extractMargins(
  facts: CompanyFacts,
  cik10: string,
  annualRevenue: AnnualRevenue[],
): FundamentalsReport["margins"] {
  const latest = annualRevenue[0];
  if (!latest || latest.valueUsd === 0) {
    return { fiscalYear: null, gross: null, operating: null, net: null };
  }
  const { periodStart: start, periodEnd: end, valueUsd: revenue } = latest;

  const marginOf = (label: string, hit: TaggedFact | null): CitedValue | null => {
    if (!hit) return null;
    const value = hit.fact.val / revenue;
    return {
      value,
      source: factCitation(
        cik10,
        hit.fact,
        `${label} margin ${(value * 100).toFixed(1)}% = us-gaap:${hit.tag} ${fmtUsd(hit.fact.val)} ` +
          `/ revenue ${fmtUsd(revenue)} (fiscal year ${start} → ${end}, accession ${hit.fact.accn})`,
      ),
    };
  };

  let gross = marginOf("gross", findForPeriod(facts, ["GrossProfit"], start, end));
  if (!gross) {
    const cost = findForPeriod(facts, COST_OF_REVENUE_TAGS, start, end);
    if (cost) {
      const value = (revenue - cost.fact.val) / revenue;
      gross = {
        value,
        source: factCitation(
          cik10,
          cost.fact,
          `gross margin ${(value * 100).toFixed(1)}% = (revenue ${fmtUsd(revenue)} − ` +
            `us-gaap:${cost.tag} ${fmtUsd(cost.fact.val)}) / revenue ` +
            `(fiscal year ${start} → ${end}, accession ${cost.fact.accn})`,
        ),
      };
    }
  }

  return {
    fiscalYear: latest.fiscalYear,
    gross,
    operating: marginOf("operating", findForPeriod(facts, ["OperatingIncomeLoss"], start, end)),
    net: marginOf("net", findForPeriod(facts, ["NetIncomeLoss", "ProfitLoss"], start, end)),
  };
}

// ---------------------------------------------------------------------------
// Debt
// ---------------------------------------------------------------------------

/** Latest balance-sheet instant of the first tag that has one (10-K/10-Q only). */
function latestInstant(facts: CompanyFacts, tags: string[]): TaggedFact | null {
  for (const tag of tags) {
    let best: XbrlFact | null = null;
    for (const f of usdFacts(facts, tag)) {
      if (f.start !== undefined || !f.form || !INSTANT_FORMS.has(f.form)) continue;
      if (
        !best ||
        f.end > best.end ||
        (f.end === best.end && (f.filed ?? "") > (best.filed ?? ""))
      ) {
        best = f;
      }
    }
    if (best) return { tag, fact: best };
  }
  return null;
}

/** Latest-filed instant of `tag` at exactly the given balance-sheet date. */
function instantAt(facts: CompanyFacts, tag: string, end: string): XbrlFact | null {
  let best: XbrlFact | null = null;
  for (const f of usdFacts(facts, tag)) {
    if (f.start !== undefined || f.end !== end || !f.form || !INSTANT_FORMS.has(f.form)) continue;
    if (!best || (f.filed ?? "") > (best.filed ?? "")) best = f;
  }
  return best;
}

/**
 * Latest balance-sheet debt picture. Long-term debt prefers the combined
 * LongTermDebt tag and falls back to noncurrent + current portions at the
 * same date. Debt-to-equity is only computed when debt and equity share a
 * balance-sheet date.
 */
export function extractDebt(facts: CompanyFacts, cik10: string): FundamentalsReport["debt"] {
  let longTermDebtUsd: CitedValue | null = null;
  let debtEnd: string | null = null;

  const combined = latestInstant(facts, ["LongTermDebt"]);
  if (combined) {
    debtEnd = combined.fact.end;
    longTermDebtUsd = {
      value: combined.fact.val,
      source: factCitation(
        cik10,
        combined.fact,
        `us-gaap:LongTermDebt = ${fmtUsd(combined.fact.val)} as of ${combined.fact.end} ` +
          `(form ${combined.fact.form}, accession ${combined.fact.accn})`,
      ),
    };
  } else {
    const noncurrent = latestInstant(facts, ["LongTermDebtNoncurrent"]);
    if (noncurrent) {
      const current = instantAt(facts, "LongTermDebtCurrent", noncurrent.fact.end);
      const value = noncurrent.fact.val + (current?.val ?? 0);
      debtEnd = noncurrent.fact.end;
      longTermDebtUsd = {
        value,
        source: factCitation(
          cik10,
          noncurrent.fact,
          `long-term debt ${fmtUsd(value)} = us-gaap:LongTermDebtNoncurrent ` +
            `${fmtUsd(noncurrent.fact.val)}${current ? ` + us-gaap:LongTermDebtCurrent ${fmtUsd(current.val)}` : ""} ` +
            `as of ${noncurrent.fact.end} (form ${noncurrent.fact.form}, accession ${noncurrent.fact.accn})`,
        ),
      };
    }
  }

  const cited = (hit: TaggedFact | null): CitedValue | null =>
    hit
      ? {
          value: hit.fact.val,
          source: factCitation(
            cik10,
            hit.fact,
            `us-gaap:${hit.tag} = ${fmtUsd(hit.fact.val)} as of ${hit.fact.end} ` +
              `(form ${hit.fact.form}, accession ${hit.fact.accn})`,
          ),
        }
      : null;

  const liabilities = latestInstant(facts, ["Liabilities"]);
  const equity = latestInstant(facts, EQUITY_TAGS);

  const ends = [debtEnd, liabilities?.fact.end ?? null, equity?.fact.end ?? null].filter(
    (e): e is string => e !== null,
  );
  const asOf = ends.length > 0 ? ends.sort().at(-1)! : null;

  const debtToEquity =
    longTermDebtUsd && equity && debtEnd === equity.fact.end && equity.fact.val !== 0
      ? longTermDebtUsd.value / equity.fact.val
      : null;

  return {
    asOf,
    longTermDebtUsd,
    totalLiabilitiesUsd: cited(liabilities),
    stockholdersEquityUsd: cited(equity),
    debtToEquity,
  };
}
