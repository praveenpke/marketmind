/**
 * Filing document text: fetch the primary 10-K/10-Q HTML and pull out
 * named item sections (Risk Factors, MD&A) for LLM extraction.
 */
import type { FilingRef } from "@marketmind/shared";
import { edgarText } from "./client.js";

/** Fetch a filing's primary document and flatten it to plain text. */
export async function fetchFilingText(ref: FilingRef): Promise<string> {
  return htmlToText(await edgarText(ref.url));
}

/** Strip tags/scripts and decode common entities from inline-XBRL HTML. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&(?:#8217|#39|apos|rsquo);/gi, "'")
    .replace(/&(?:#8220|#8221|ldquo|rdquo);/gi, '"')
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/[\u00a0\u2007\u202f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface SectionSpec {
  /** Case-insensitive regex source matching the section heading. */
  start: string;
  /** Regex sources for headings that terminate the section. */
  ends: string[];
}

/**
 * Item-number/title separator ("Item 1A. Risk Factors", "Item 1A—Risk
 * Factors"). Deliberately excludes commas and quotes so cross-references
 * like `Part I, Item 1A, "Risk Factors"` don't match; headings are anchored
 * to their official titles for the same reason ("Item 1A of this Form 10-K
 * under the heading ..." must not count as a heading).
 */
const SEP = String.raw`[\s.:–—-]{0,6}`;

/**
 * Inline-XBRL rendering can split heading words across spans, which the
 * text flattener turns into stray spaces ("ITEM 1A. RIS K FACTORS" in
 * MSFT's 10-K). Match titles letter-by-letter with small optional gaps
 * (apostrophes included, for "Management's").
 */
function flexTitle(title: string): string {
  return title
    .split(" ")
    .map((word) => word.split("").join(String.raw`[\s'’]{0,3}`))
    .join(String.raw`\s{1,3}`);
}

/** Item 1A (Risk Factors) of a 10-K, ending at Item 1B/1C (or Item 2). */
export const RISK_FACTORS_10K: SectionSpec = {
  start: String.raw`item\s*1a${SEP}${flexTitle("risk factors")}`,
  ends: [
    String.raw`item\s*1b${SEP}${flexTitle("unresolved")}`,
    String.raw`item\s*1c${SEP}${flexTitle("cybersecurity")}`,
    String.raw`item\s*2${SEP}${flexTitle("properties")}`,
  ],
};

/** Item 7 (MD&A) of a 10-K, ending at Item 7A (or Item 8). */
export const MDA_10K: SectionSpec = {
  start: String.raw`item\s*7${SEP}${flexTitle("managements discussion")}`,
  ends: [
    String.raw`item\s*7a${SEP}${flexTitle("quantitative")}`,
    String.raw`item\s*8${SEP}${flexTitle("financial statements")}`,
  ],
};

export interface ExtractSectionOptions {
  /** Candidates shorter than this are discarded (TOC rows, cross-references). */
  minLength?: number;
  /** Returned section text is capped at this many characters. */
  maxLength?: number;
}

/**
 * Extract an item section from flattened filing text. Headings also appear
 * in the table of contents and in cross-references, so every occurrence of
 * the start heading is tried and the longest resulting span wins. Spans
 * shorter than minLength (TOC rows) are discarded, and a candidate must be
 * terminated by one of the end headings — otherwise a cross-reference late
 * in the document (e.g. "see Item 1A" inside the MD&A) would swallow the
 * rest of the filing and out-length the real section.
 */
export function extractSection(
  text: string,
  spec: SectionSpec,
  { minLength = 1000, maxLength = 60_000 }: ExtractSectionOptions = {},
): string | null {
  const startRe = new RegExp(spec.start, "gi");
  const endRes = spec.ends.map((src) => new RegExp(src, "i"));
  const searchWindow = maxLength + 100_000;

  let best: string | null = null;
  let match: RegExpExecArray | null;
  let guard = 0;
  while ((match = startRe.exec(text)) !== null && guard++ < 50) {
    const bodyFrom = match.index + match[0].length;
    const rest = text.slice(bodyFrom, bodyFrom + searchWindow);
    let endIdx = -1;
    for (const endRe of endRes) {
      const endMatch = endRe.exec(rest);
      if (endMatch && (endIdx === -1 || endMatch.index < endIdx)) endIdx = endMatch.index;
    }
    if (endIdx === -1) continue; // unterminated span — a cross-reference, not the section
    const body = rest.slice(0, endIdx);
    if (body.length < minLength) continue;
    const candidate = match[0] + body;
    if (!best || candidate.length > best.length) best = candidate;
  }
  if (!best) return null;
  return (best.length > maxLength ? best.slice(0, maxLength) : best).trim();
}
