import { z } from "zod";
import { CitationSchema } from "./citations.js";

/** Which agent produced a piece of evidence. */
export const EvidenceKindSchema = z.enum(["fundamentals", "technicals", "news"]);
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;

/**
 * One piece of gathered evidence with a stable ID (F1, T3, N2, …). The debate
 * and synthesis nodes cite evidence by ID only; the citation gate checks
 * referential integrity against these IDs, and the dashboard renders each
 * item's citation as an expandable footnote.
 */
export const EvidenceItemSchema = z.object({
  /** Stable ID: F# = fundamentals, T# = technicals, N# = news. */
  id: z.string().regex(/^[FTN]\d+$/, "expected an evidence id like F1, T3 or N2"),
  kind: EvidenceKindSchema,
  /** Human-readable statement of the fact, as shown to the debate LLM. */
  statement: z.string().min(1),
  citation: CitationSchema,
});
export type EvidenceItem = z.infer<typeof EvidenceItemSchema>;

export const DebateRoleSchema = z.enum(["bull", "bear"]);
export type DebateRole = z.infer<typeof DebateRoleSchema>;

export const DebatePhaseSchema = z.enum(["opening", "rebuttal"]);
export type DebatePhase = z.infer<typeof DebatePhaseSchema>;

/** One turn of the bull/bear debate. Arguments cite evidence IDs only. */
export const DebateTurnSchema = z.object({
  role: DebateRoleSchema,
  phase: DebatePhaseSchema,
  argument: z.string().min(1),
  /** Evidence IDs (from the shared state) backing this argument. */
  citedEvidenceIds: z.array(z.string().min(1)).min(1),
});
export type DebateTurn = z.infer<typeof DebateTurnSchema>;

export const VerdictLabelSchema = z.enum(["bullish", "neutral", "bearish"]);
export type VerdictLabel = z.infer<typeof VerdictLabelSchema>;

export const VerdictSchema = z.object({
  label: VerdictLabelSchema,
  /** 0 = a coin flip, 1 = maximum conviction. */
  confidence: z.number().min(0).max(1),
});
export type Verdict = z.infer<typeof VerdictSchema>;

/**
 * One row of the brief's claims table. `evidenceIds.min(1)` is the citation
 * guarantee: a brief cannot pass `ResearchBriefSchema` with an uncited claim.
 */
export const BriefClaimSchema = z.object({
  claim: z.string().min(1),
  /** Evidence IDs backing the claim — at least one, all must resolve. */
  evidenceIds: z.array(z.string().min(1)).min(1),
});
export type BriefClaim = z.infer<typeof BriefClaimSchema>;

/**
 * The final research brief produced by the synthesis node, after passing the
 * citation gate (every claim cites ≥1 evidence ID and every cited ID exists).
 */
export const ResearchBriefSchema = z.object({
  ticker: z.string().min(1),
  question: z.string().min(1),
  thesis: z.string().min(1),
  keyRisks: z.array(z.string().min(1)).min(1),
  verdict: VerdictSchema,
  claims: z.array(BriefClaimSchema).min(1),
});
export type ResearchBrief = z.infer<typeof ResearchBriefSchema>;

/**
 * A finished brief persisted in the DuckDB `briefs` table. The dashboard's
 * "latest briefs" view reads these, and the backtester replays them: `asOf`
 * is the point-in-time date the recommendation applies to (equals the run
 * date for live API runs; historical seed runs set past dates).
 */
export const StoredBriefSchema = z.object({
  id: z.number().int(),
  ticker: z.string().min(1),
  question: z.string().min(1),
  /** Point-in-time recommendation date (YYYY-MM-DD). */
  asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD"),
  /** ISO-8601 timestamp of when the brief row was written. */
  createdAt: z.string().min(1),
  brief: ResearchBriefSchema,
  evidence: z.array(EvidenceItemSchema),
});
export type StoredBrief = z.infer<typeof StoredBriefSchema>;
