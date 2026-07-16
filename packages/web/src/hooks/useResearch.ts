/**
 * Client-side state machine for one research run.
 *
 * Drives `POST /api/research/:ticker` over fetch-based SSE (lib/sse.ts) and
 * folds the named events into a per-node timeline the pipeline view renders:
 *   progress → node started / finished / retrying
 *   brief    → terminal success (brief + full evidence pool)
 *   error    → terminal failure (e.g. "ANTHROPIC_API_KEY missing — …")
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ResearchBriefEventSchema,
  ResearchErrorEventSchema,
  ResearchProgressEventSchema,
  type EvidenceItem,
  type ResearchBrief,
} from "@marketmind/shared";
import { streamSse } from "../lib/sse";

export type NodeStatus = "running" | "done" | "retrying";

export interface NodeState {
  node: string;
  status: NodeStatus;
  /** Total evidence items this node contributed. */
  evidenceAdded: number;
  /** Latest human-readable summary from the server. */
  detail: string;
}

export type ResearchPhase = "idle" | "streaming" | "done" | "error";

export interface ResearchRun {
  phase: ResearchPhase;
  ticker: string | null;
  /** Nodes in the order they first reported, with live statuses. */
  nodes: NodeState[];
  brief: ResearchBrief | null;
  evidence: EvidenceItem[];
  error: string | null;
}

const IDLE: ResearchRun = {
  phase: "idle",
  ticker: null,
  nodes: [],
  brief: null,
  evidence: [],
  error: null,
};

function applyProgress(
  nodes: NodeState[],
  ev: { node: string; status: "started" | "finished" | "retrying"; evidenceAdded: number; detail: string },
): NodeState[] {
  const status: NodeStatus =
    ev.status === "started" ? "running" : ev.status === "finished" ? "done" : "retrying";
  const existing = nodes.find((n) => n.node === ev.node);
  if (!existing) {
    return [...nodes, { node: ev.node, status, evidenceAdded: ev.evidenceAdded, detail: ev.detail }];
  }
  return nodes.map((n) =>
    n.node !== ev.node
      ? n
      : {
          ...n,
          status,
          evidenceAdded: n.evidenceAdded + ev.evidenceAdded,
          // A synthesis-retry "started" shouldn't wipe the rejection detail.
          detail: ev.detail === "" ? n.detail : ev.detail,
        },
  );
}

export interface UseResearch {
  run: ResearchRun;
  start: (ticker: string, question?: string) => void;
  cancel: () => void;
}

export function useResearch(): UseResearch {
  const [run, setRun] = useState<ResearchRun>(IDLE);
  const abortRef = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setRun((r) => (r.phase === "streaming" ? { ...r, phase: "idle" } : r));
  }, []);

  useEffect(() => () => abortRef.current?.abort(), []);

  const start = useCallback((ticker: string, question?: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRun({ ...IDLE, phase: "streaming", ticker });

    void (async () => {
      try {
        const body = question && question.trim() !== "" ? { question: question.trim() } : {};
        for await (const msg of streamSse(
          `/api/research/${encodeURIComponent(ticker)}`,
          body,
          controller.signal,
        )) {
          const payload: unknown = JSON.parse(msg.data);
          if (msg.event === "progress") {
            const ev = ResearchProgressEventSchema.parse(payload);
            setRun((r) => ({ ...r, nodes: applyProgress(r.nodes, ev) }));
          } else if (msg.event === "brief") {
            const ev = ResearchBriefEventSchema.parse(payload);
            setRun((r) => ({ ...r, phase: "done", brief: ev.brief, evidence: ev.evidence }));
          } else if (msg.event === "error") {
            const ev = ResearchErrorEventSchema.parse(payload);
            setRun((r) => ({ ...r, phase: "error", error: ev.message }));
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        setRun((r) => ({ ...r, phase: "error", error: message }));
      }
    })();
  }, []);

  return { run, start, cancel };
}
