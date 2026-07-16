/**
 * Evidence extraction — turns the three agent reports into flat lists of
 * `EvidenceItem`s with stable IDs (F1…, T1…, N1…). The debate and synthesis
 * nodes see only these statements and cite by ID; the citation gate verifies
 * every cited ID resolves back to a real citation. Pure functions, unit-tested
 * with synthetic reports.
 */
import type {
  EvidenceItem,
  FundamentalsReport,
  NewsReport,
  TechnicalsReport,
} from "@marketmind/shared";

function pct(fraction: number): string {
  const v = fraction * 100;
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;
}

function pctUnsigned(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

function usd(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1e9) return `$${(value / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `$${(value / 1e6).toFixed(1)}M`;
  return `$${value.toLocaleString("en-US")}`;
}

/** F1, F2, … — one item per cited fundamentals fact. */
export function fundamentalsEvidence(report: FundamentalsReport): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  const push = (statement: string, citation: EvidenceItem["citation"]) => {
    items.push({ id: `F${items.length + 1}`, kind: "fundamentals", statement, citation });
  };

  for (const rev of report.annualRevenue) {
    push(
      `${report.ticker} FY${rev.fiscalYear} revenue was ${usd(rev.valueUsd)} ` +
        `(fiscal period ${rev.periodStart} to ${rev.periodEnd}).`,
      rev.source,
    );
  }

  const { fiscalYear, gross, operating, net } = report.margins;
  const fy = fiscalYear !== null ? `FY${fiscalYear} ` : "";
  if (gross) push(`${report.ticker} ${fy}gross margin was ${pctUnsigned(gross.value)}.`, gross.source);
  if (operating) {
    push(`${report.ticker} ${fy}operating margin was ${pctUnsigned(operating.value)}.`, operating.source);
  }
  if (net) push(`${report.ticker} ${fy}net margin was ${pctUnsigned(net.value)}.`, net.source);

  const { asOf, longTermDebtUsd, totalLiabilitiesUsd, stockholdersEquityUsd, debtToEquity } =
    report.debt;
  const asOfSuffix = asOf ? ` as of ${asOf}` : "";
  if (longTermDebtUsd) {
    push(`${report.ticker} long-term debt was ${usd(longTermDebtUsd.value)}${asOfSuffix}.`, longTermDebtUsd.source);
  }
  if (totalLiabilitiesUsd) {
    push(`${report.ticker} total liabilities were ${usd(totalLiabilitiesUsd.value)}${asOfSuffix}.`, totalLiabilitiesUsd.source);
  }
  if (stockholdersEquityUsd) {
    const d2e = debtToEquity !== null ? ` (long-term debt / equity = ${debtToEquity.toFixed(2)})` : "";
    push(
      `${report.ticker} stockholders' equity was ${usd(stockholdersEquityUsd.value)}${asOfSuffix}${d2e}.`,
      stockholdersEquityUsd.source,
    );
  }

  for (const delta of report.riskFactorDeltas) {
    push(
      `Risk-factor change (${delta.change}) in ${report.ticker}'s latest 10-K — ` +
        `${delta.topic}: ${delta.detail}`,
      delta.source,
    );
  }

  if (report.mdAndASummary) {
    push(`MD&A summary (latest 10-K): ${report.mdAndASummary.summary}`, report.mdAndASummary.source);
  }

  return items;
}

/** T1, T2, … — one item per cited technicals stat (null stats skipped). */
export function technicalsEvidence(report: TechnicalsReport): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  const push = (statement: string, citation: EvidenceItem["citation"]) => {
    items.push({ id: `T${items.length + 1}`, kind: "technicals", statement, citation });
  };
  const t = report.ticker;

  const windows = [
    ["1m", "1-month"],
    ["6m", "6-month"],
    ["1y", "1-year"],
    ["5y", "5-year"],
  ] as const;
  for (const [window, label] of windows) {
    const ret = report.returns[window];
    if (ret && ret.value !== null) {
      push(`${t} ${label} price return was ${pct(ret.value)} (as of ${report.asOf}).`, ret.citation);
    }
  }

  const dd = report.maxDrawdown.value;
  push(
    `${t}'s worst historical drawdown was ${pct(dd.drawdown)}, from a peak close of ` +
      `${dd.peakClose.toFixed(2)} on ${dd.peakDate} to a trough close of ` +
      `${dd.troughClose.toFixed(2)} on ${dd.troughDate}.`,
    report.maxDrawdown.citation,
  );

  const w52 = report.week52.value;
  push(
    `${t}'s 52-week range is ${w52.low.toFixed(2)}–${w52.high.toFixed(2)}; the latest close ` +
      `${w52.currentClose.toFixed(2)} sits at ${pctUnsigned(w52.positionInRange)} of that range ` +
      `(0% = at the low, 100% = at the high).`,
    report.week52.citation,
  );

  const sma = report.sma.value;
  if (sma.sma50 !== null && sma.sma200 !== null) {
    const state =
      sma.crossover === "golden"
        ? "a golden cross (SMA-50 above SMA-200)"
        : sma.crossover === "death"
          ? "a death cross (SMA-50 below SMA-200)"
          : "SMA-50 exactly at SMA-200";
    const since = sma.lastCrossoverDate ? `, last flipped on ${sma.lastCrossoverDate}` : "";
    push(
      `${t} shows ${state}: SMA-50 = ${sma.sma50.toFixed(2)}, SMA-200 = ${sma.sma200.toFixed(2)}${since}.`,
      report.sma.citation,
    );
  }

  const vol = report.volatility.value;
  if (vol.realized30dAnnualized !== null && vol.percentileVsOwnHistory !== null) {
    push(
      `${t}'s 30-day realized volatility is ${pctUnsigned(vol.realized30dAnnualized)} annualized — ` +
        `the ${pctUnsigned(vol.percentileVsOwnHistory)} percentile of its own history.`,
      report.volatility.citation,
    );
  }

  return items;
}

/** N1, N2, … — one item per classified headline. */
export function newsEvidence(report: NewsReport): EvidenceItem[] {
  return report.articles.map((article, i) => ({
    id: `N${i + 1}`,
    kind: "news" as const,
    statement:
      `News (${article.sourceName}, ${article.publishedAt.slice(0, 10)}, classified ` +
      `${article.sentiment} ${article.score >= 0 ? "+" : ""}${article.score.toFixed(2)}): ` +
      `"${article.title}" — ${article.rationale}`,
    citation: article.citation,
  }));
}
