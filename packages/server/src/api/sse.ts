/**
 * SSE bridge for the research pipeline — pure logic, no Express.
 *
 * `streamResearch()` yields one event per COMPLETED node. This module turns
 * that into the richer started/finished/retrying progress protocol the
 * dashboard renders (shared `ResearchProgressEventSchema`), infers "started"
 * events from the graph topology (router → 3 parallel agents → debate →
 * synthesis, with a synthesis retry loop), accumulates the evidence pool, and
 * serializes frames to the SSE wire format.
 */
import type {
  EvidenceItem,
  ResearchBrief,
  ResearchBriefEvent,
  ResearchErrorEvent,
  ResearchProgressEvent,
} from "@marketmind/shared";
import type { ResearchStreamEvent, ResearchStateType } from "../pipeline/graph.js";

/** One SSE frame before wire serialization. */
export interface SseFrame {
  event: "progress" | "brief" | "error";
  data: ResearchProgressEvent | ResearchBriefEvent | ResearchErrorEvent;
}

/** Serialize one frame to the SSE wire format (JSON is single-line safe). */
export function formatSseFrame(frame: SseFrame): string {
  return `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`;
}

const AGENT_NODES = ["fundamentals-agent", "technicals-agent", "news-agent"] as const;

function progress(
  node: string,
  status: ResearchProgressEvent["status"],
  evidenceAdded = 0,
  detail = "",
): SseFrame {
  return { event: "progress", data: { node, status, evidenceAdded, detail } };
}

function pct(value: number | null | undefined): string {
  return value === null || value === undefined ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

/** Short human-readable summary of a completed node's update. */
export function describeUpdate(node: string, update: Partial<ResearchStateType>): string {
  switch (node) {
    case "router":
      return `ticker ${update.ticker} validated (prices: ${update.hasPrices}, SEC filer: ${update.hasFiler})`;
    case "fundamentals-agent": {
      const r = update.fundamentals;
      if (!r) return "skipped (not an SEC filer)";
      return `${r.entityName}: ${r.annualRevenue.length} FY revenue rows, ${r.riskFactorDeltas.length} risk-factor deltas`;
    }
    case "technicals-agent": {
      const r = update.technicals;
      if (!r) return "skipped (no price history loaded)";
      return `asOf ${r.asOf}: 1y return ${pct(r.returns["1y"]?.value)}, 52w position ${pct(
        r.week52.value.positionInRange,
      )}, ${r.sma.value.crossover} cross`;
    }
    case "news-agent": {
      const r = update.sentiment;
      if (!r) return "no report";
      return `${r.articleCount} articles via ${r.sourceName}: overall ${r.overall}`;
    }
    case "debate":
      return (update.debateTranscript ?? [])
        .map((t) => `${t.role} ${t.phase} cites [${t.citedEvidenceIds.join(", ")}]`)
        .join("; ");
    case "synthesis":
      if (update.brief) {
        const v = update.brief.verdict;
        return `brief accepted by citation gate — ${v.label} (confidence ${v.confidence})`;
      }
      return `citation gate rejected the brief: ${(update.briefProblems ?? []).join(" | ")}`;
    default:
      return "";
  }
}

/**
 * Stateful per-request session: feed it the pipeline's completed-node events
 * and it returns the SSE frames to write, tracking the parallel-agent join
 * (debate "started" fires only after all three agents finish) and the
 * synthesis retry loop, while accumulating evidence for the terminal brief.
 */
export class ResearchSseSession {
  private readonly evidence: EvidenceItem[] = [];
  private brief: ResearchBrief | null = null;
  private agentsFinished = 0;

  /** Frames to write as soon as the stream opens. */
  start(): SseFrame[] {
    return [progress("router", "started")];
  }

  /** Frames for one completed-node event from `streamResearch()`. */
  handle(ev: ResearchStreamEvent): SseFrame[] {
    const { node, update } = ev;
    if (update.evidence) this.evidence.push(...update.evidence);
    if (update.brief) this.brief = update.brief;

    // A synthesis event without a brief is a citation-gate rejection → retry.
    const isRetry = node === "synthesis" && !update.brief;
    const frames: SseFrame[] = [
      progress(
        node,
        isRetry ? "retrying" : "finished",
        update.evidence?.length ?? 0,
        describeUpdate(node, update),
      ),
    ];

    // Infer what starts next from the graph topology.
    if (node === "router") {
      frames.push(...AGENT_NODES.map((agent) => progress(agent, "started")));
    } else if ((AGENT_NODES as readonly string[]).includes(node)) {
      this.agentsFinished++;
      if (this.agentsFinished === AGENT_NODES.length) frames.push(progress("debate", "started"));
    } else if (node === "debate" || isRetry) {
      frames.push(progress("synthesis", "started"));
    }
    return frames;
  }

  /** Terminal frame after the stream ends: the brief, or an error if none was accepted. */
  finish(): SseFrame {
    if (this.brief) {
      return { event: "brief", data: { brief: this.brief, evidence: this.evidence } };
    }
    return this.error(new Error("Pipeline finished without an accepted brief."));
  }

  /** Terminal frame when the pipeline rejects mid-stream (e.g. missing API key). */
  error(err: unknown): SseFrame {
    const message = err instanceof Error ? err.message : String(err);
    return { event: "error", data: { message } };
  }
}
