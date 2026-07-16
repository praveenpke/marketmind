/**
 * Research pipeline panel: run controls + live node-by-node timeline fed by
 * the SSE progress stream (useResearch). Terminal errors render either a
 * setup callout (missing ANTHROPIC_API_KEY) or a plain error box.
 */
import { useState } from "react";
import type { NodeState, ResearchRun } from "../hooks/useResearch";

/** Static pipeline shape — mirrors the LangGraph in server/src/pipeline/graph.ts. */
const PIPELINE_NODES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "router", label: "Router" },
  { id: "fundamentals-agent", label: "Fundamentals · SEC EDGAR" },
  { id: "technicals-agent", label: "Technicals · DuckDB SQL" },
  { id: "news-agent", label: "News / Sentiment · RSS" },
  { id: "debate", label: "Debate · Bull vs Bear" },
  { id: "synthesis", label: "Synthesis · Citation gate" },
];

type RowStatus = "pending" | "running" | "done" | "retrying";

interface Row {
  id: string;
  label: string;
  status: RowStatus;
  evidenceAdded: number;
  detail: string;
}

function buildRows(nodes: readonly NodeState[]): Row[] {
  const byId = new Map(nodes.map((n) => [n.node, n]));
  const rows: Row[] = PIPELINE_NODES.map(({ id, label }) => {
    const live = byId.get(id);
    byId.delete(id);
    return {
      id,
      label,
      status: live?.status ?? "pending",
      evidenceAdded: live?.evidenceAdded ?? 0,
      detail: live?.detail ?? "",
    };
  });
  // Any node the server reports that we don't know statically still renders.
  for (const extra of byId.values()) {
    rows.push({
      id: extra.node,
      label: extra.node,
      status: extra.status,
      evidenceAdded: extra.evidenceAdded,
      detail: extra.detail,
    });
  }
  return rows;
}

const STATUS_TEXT: Record<RowStatus, string> = {
  pending: "queued",
  running: "running",
  done: "done",
  retrying: "retrying",
};

const DOT_GLYPH: Record<RowStatus, string> = {
  pending: "",
  running: "●",
  done: "✓",
  retrying: "!",
};

function MissingKeyCallout() {
  return (
    <div className="callout">
      <h3>Claude API key required</h3>
      <p>
        Quotes, charts and the DuckDB technicals all run keyless — but the agents' extraction, debate
        and synthesis steps call the Claude API. Add a key to <code>marketmind/.env</code>:
      </p>
      <pre>
        <span className="c"># marketmind/.env</span>
        {"\n"}ANTHROPIC_API_KEY=sk-ant-api03-...
      </pre>
      <p>
        Get one at console.anthropic.com → API keys, restart <code>npm run dev</code>, and rerun the research.
      </p>
      <p className="models">
        Per-node model routing: claude-haiku-4-5 (extraction) · claude-sonnet-4-6 (debate + synthesis)
      </p>
    </div>
  );
}

export interface PipelinePanelProps {
  ticker: string;
  run: ResearchRun;
  onRun: (ticker: string, question?: string) => void;
  onCancel: () => void;
}

export function PipelinePanel({ ticker, run, onRun, onCancel }: PipelinePanelProps) {
  const [question, setQuestion] = useState("");
  const streaming = run.phase === "streaming";
  const rows = buildRows(run.nodes);
  const missingKey = run.phase === "error" && (run.error ?? "").includes("ANTHROPIC_API_KEY");

  const submit = (): void => {
    if (!streaming) onRun(ticker, question.trim() === "" ? undefined : question.trim());
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="panel-title">
          <span className="idx">02</span>Research pipeline
        </h2>
        <div className="chart-head-meta">
          <span className="chart-ticker">{run.ticker ?? ticker}</span>
        </div>
      </div>
      <div className="panel-body">
        <div className="run-row">
          <input
            type="text"
            className="question-input"
            placeholder={`Optional question — e.g. "Is ${ticker}'s valuation stretched?"`}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit();
            }}
            disabled={streaming}
          />
          {streaming ? (
            <button type="button" className="run-btn ghost" onClick={onCancel}>
              Cancel
            </button>
          ) : (
            <button type="button" className="run-btn" onClick={submit}>
              Run research
            </button>
          )}
        </div>

        {run.phase === "idle" && (
          <p className="pipeline-idle">
            Six-node LangGraph run: fundamentals (EDGAR filings), technicals (DuckDB SQL) and news
            sentiment fan out in parallel, a bull and a bear debate the evidence, then synthesis
            writes a brief where every claim must cite evidence.{" "}
            <span className="cmd">Search a ticker or press RUN to start.</span>
          </p>
        )}

        <ol className="pipeline">
          {rows.map((row) => (
            <li key={row.id} className="pipe-node" data-status={row.status}>
              <span className="pipe-dot">{DOT_GLYPH[row.status]}</span>
              <div className="pipe-row">
                <span className="pipe-name">{row.label}</span>
                <span className="pipe-status">{STATUS_TEXT[row.status]}</span>
                {row.evidenceAdded > 0 && (
                  <span className="pipe-evidence">+{row.evidenceAdded} evidence</span>
                )}
              </div>
              {row.detail !== "" && <div className="pipe-detail">{row.detail}</div>}
            </li>
          ))}
        </ol>

        {run.phase === "error" &&
          (missingKey ? (
            <MissingKeyCallout />
          ) : (
            <div className="error-box">
              <span className="tag">Pipeline error</span>
              {run.error}
            </div>
          ))}
      </div>
    </section>
  );
}
