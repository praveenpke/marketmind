/**
 * The rendered research brief: thesis, verdict badge with confidence meter,
 * key risks, and the claims table where each row expands into footnotes —
 * one per cited evidence ID, linking out to EDGAR filings / articles or
 * showing the exact DuckDB SQL behind a technical stat.
 */
import { useMemo, useState } from "react";
import type { Citation, EvidenceItem, ResearchBrief } from "@marketmind/shared";
import { TradeTicket } from "./TradeTicket";

function CitationBlock({ citation }: { citation: Citation }) {
  switch (citation.type) {
    case "filing":
      return (
        <div className="footnote-cite">
          <a href={citation.url} target="_blank" rel="noreferrer">
            SEC EDGAR · {citation.accessionNumber}
          </a>
          <span className="snippet">“{citation.snippet}”</span>
        </div>
      );
    case "price-series":
      return (
        <div className="footnote-cite">
          <span className="footnote-meta">
            DUCKDB · {citation.dateRange.start} → {citation.dateRange.end}
          </span>
          <pre>{citation.sql}</pre>
        </div>
      );
    case "article":
      return (
        <div className="footnote-cite">
          <a href={citation.url} target="_blank" rel="noreferrer">
            {citation.headline}
          </a>
          {citation.publishedAt !== undefined && (
            <div className="footnote-meta">{new Date(citation.publishedAt).toLocaleString()}</div>
          )}
        </div>
      );
  }
}

function Footnote({ item }: { item: EvidenceItem }) {
  return (
    <div className="footnote">
      <div className="footnote-head">
        <span className="fn-chip" data-kind={item.kind}>
          {item.id}
        </span>
        <span className="footnote-meta">{item.kind}</span>
      </div>
      <p className="footnote-statement">{item.statement}</p>
      <CitationBlock citation={item.citation} />
    </div>
  );
}

export interface BriefViewProps {
  brief: ResearchBrief;
  evidence: EvidenceItem[];
  /** Latest live quote for the brief's ticker — feeds the paper ticket estimate. */
  lastPrice: number | null;
}

export function BriefView({ brief, evidence, lastPrice }: BriefViewProps) {
  const evidenceById = useMemo(() => new Map(evidence.map((e) => [e.id, e])), [evidence]);
  const [openRows, setOpenRows] = useState<ReadonlySet<number>>(new Set());

  const toggleRow = (i: number): void => {
    setOpenRows((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  };

  const confidencePct = Math.round(brief.verdict.confidence * 100);

  return (
    <section className="panel brief">
      <div className="panel-head">
        <h2 className="panel-title">
          <span className="idx">03</span>Research brief
        </h2>
      </div>
      <div className="panel-body">
        <div className="brief-head">
          <h1 className="brief-title">{brief.ticker}</h1>
          <span className="verdict" data-label={brief.verdict.label}>
            {brief.verdict.label}
            <span className="meter">
              <i style={{ width: `${confidencePct}%` }} />
            </span>
            {confidencePct}%
          </span>
        </div>
        <p className="brief-question">Q — {brief.question}</p>
        <p className="thesis">{brief.thesis}</p>

        {/* Act on the verdict without leaving the research view. */}
        <TradeTicket ticker={brief.ticker} lastPrice={lastPrice} />

        <div className="brief-cols">
          <div>
            <h3 className="panel-title" style={{ marginBottom: 12 }}>
              Claims · every row cites evidence
            </h3>
            <table className="claims">
              <thead>
                <tr>
                  <th>Claim</th>
                  <th>Cites</th>
                </tr>
              </thead>
              <tbody>
                {brief.claims.map((claim, i) => {
                  const open = openRows.has(i);
                  const items = claim.evidenceIds
                    .map((id) => evidenceById.get(id))
                    .filter((e): e is EvidenceItem => e !== undefined);
                  return (
                    <FragmentRow
                      key={i}
                      claim={claim.claim}
                      evidenceIds={claim.evidenceIds}
                      items={items}
                      open={open}
                      onToggle={() => toggleRow(i)}
                      kindOf={(id) => evidenceById.get(id)?.kind ?? "fundamentals"}
                    />
                  );
                })}
              </tbody>
            </table>
          </div>

          <div>
            <h3 className="panel-title" style={{ marginBottom: 4 }}>
              Key risks
            </h3>
            <ul className="risks">
              {brief.keyRisks.map((risk, i) => (
                <li key={i}>{risk}</li>
              ))}
            </ul>
          </div>
        </div>

        <details className="appendix">
          <summary>Full evidence pool · {evidence.length} items</summary>
          {evidence.map((item) => (
            <Footnote key={item.id} item={item} />
          ))}
        </details>
      </div>
    </section>
  );
}

interface FragmentRowProps {
  claim: string;
  evidenceIds: readonly string[];
  items: readonly EvidenceItem[];
  open: boolean;
  onToggle: () => void;
  kindOf: (id: string) => string;
}

/** One claim row plus (when expanded) its footnotes row. */
function FragmentRow({ claim, evidenceIds, items, open, onToggle, kindOf }: FragmentRowProps) {
  return (
    <>
      <tr className="claim-row" data-open={open} onClick={onToggle}>
        <td>
          <span className="claim-text">{claim}</span>
        </td>
        <td>
          {evidenceIds.map((id) => (
            <span key={id} className="fn-chip" data-kind={kindOf(id)}>
              {id}
            </span>
          ))}
          <div className="claim-caret">{open ? "▾ hide sources" : "▸ show sources"}</div>
        </td>
      </tr>
      {open && (
        <tr className="footnotes">
          <td colSpan={2}>
            {items.length === 0 ? (
              <div className="footnote">
                <p className="footnote-statement">Evidence not found in pool.</p>
              </div>
            ) : (
              items.map((item) => <Footnote key={item.id} item={item} />)
            )}
          </td>
        </tr>
      )}
    </>
  );
}
