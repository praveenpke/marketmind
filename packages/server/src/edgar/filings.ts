/**
 * EDGAR submissions API: latest 10-K / 10-Q filing metadata for a CIK.
 * https://data.sec.gov/submissions/CIK##########.json
 */
import type { FilingRef } from "@marketmind/shared";
import { edgarJson } from "./client.js";

export interface SubmissionsRecent {
  accessionNumber: string[];
  filingDate: string[];
  reportDate: string[];
  form: string[];
  primaryDocument: string[];
}

export interface Submissions {
  cik: string;
  name: string;
  filings: { recent: SubmissionsRecent };
}

export async function fetchSubmissions(cik10: string): Promise<Submissions> {
  return edgarJson<Submissions>(`https://data.sec.gov/submissions/CIK${cik10}.json`);
}

/** Human-browsable filing index page (used as the citation URL for XBRL facts). */
export function filingIndexUrl(cik10: string, accessionNumber: string): string {
  const cik = Number(cik10); // strips the zero padding
  const accnFlat = accessionNumber.replace(/-/g, "");
  return `https://www.sec.gov/Archives/edgar/data/${cik}/${accnFlat}/${accessionNumber}-index.htm`;
}

/** Direct URL of a filing's primary document (the actual 10-K/10-Q HTML). */
export function filingDocumentUrl(
  cik10: string,
  accessionNumber: string,
  primaryDocument: string,
): string {
  const cik = Number(cik10);
  const accnFlat = accessionNumber.replace(/-/g, "");
  return `https://www.sec.gov/Archives/edgar/data/${cik}/${accnFlat}/${primaryDocument}`;
}

/**
 * Newest-first filings of an exact form type from the submissions payload.
 * The payload stores filings as parallel arrays already sorted newest-first.
 * Exact match means amendments ("10-K/A") are excluded.
 *
 * `asOf` (YYYY-MM-DD) keeps only filings FILED on or before that date — the
 * point-in-time mode used by the backtest seeder (a historical run must not
 * see filings the market didn't have yet).
 */
export function latestFilings(
  subs: Submissions,
  cik10: string,
  form: string,
  limit: number,
  asOf?: string,
): FilingRef[] {
  const r = subs.filings.recent;
  const out: FilingRef[] = [];
  for (let i = 0; i < r.form.length && out.length < limit; i++) {
    if (r.form[i] !== form) continue;
    const accessionNumber = r.accessionNumber[i];
    const filingDate = r.filingDate[i];
    const primaryDocument = r.primaryDocument[i];
    if (!accessionNumber || !filingDate || !primaryDocument) continue;
    if (asOf !== undefined && filingDate > asOf) continue;
    const reportDate = r.reportDate[i];
    out.push({
      form,
      accessionNumber,
      filingDate,
      reportDate: reportDate ? reportDate : null,
      primaryDocument,
      url: filingDocumentUrl(cik10, accessionNumber, primaryDocument),
    });
  }
  return out;
}
