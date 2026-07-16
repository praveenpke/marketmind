import { z } from "zod";
import { EvidenceItemSchema, ResearchBriefSchema } from "./brief.js";

/**
 * SSE payloads for `POST /api/research/:ticker`.
 *
 * The stream uses named SSE events; each `data:` line is one JSON payload:
 *   - `event: progress` → ResearchProgressEvent (node started/finished/retrying)
 *   - `event: brief`    → ResearchBriefEvent (terminal on success)
 *   - `event: error`    → ResearchErrorEvent (terminal on failure)
 */
export const ResearchProgressEventSchema = z.object({
  /** Pipeline node: router, fundamentals-agent, technicals-agent, news-agent, debate, synthesis. */
  node: z.string().min(1),
  /** "retrying" = the citation gate rejected the brief and synthesis will rerun. */
  status: z.enum(["started", "finished", "retrying"]),
  /** How many evidence items THIS node added (0 for started/skipped/non-agent nodes). */
  evidenceAdded: z.number().int().nonnegative(),
  /** Short human-readable summary of what the node did ("" for started). */
  detail: z.string(),
});
export type ResearchProgressEvent = z.infer<typeof ResearchProgressEventSchema>;

/** Terminal success event: the accepted brief plus the full evidence pool for footnotes. */
export const ResearchBriefEventSchema = z.object({
  brief: ResearchBriefSchema,
  evidence: z.array(EvidenceItemSchema),
});
export type ResearchBriefEvent = z.infer<typeof ResearchBriefEventSchema>;

/** Terminal failure event (e.g. "ANTHROPIC_API_KEY missing — add it to .env"). */
export const ResearchErrorEventSchema = z.object({
  message: z.string().min(1),
});
export type ResearchErrorEvent = z.infer<typeof ResearchErrorEventSchema>;
