/**
 * Citation-enforcement gate for the synthesis node (pure logic, no LLM).
 *
 * A candidate brief passes only if:
 *   1. it matches the brief shape (zod),
 *   2. every claims-table row cites at least one evidence ID, and
 *   3. every cited evidence ID resolves to a piece of gathered evidence
 *      (no dangling IDs — referential integrity against the shared state).
 *
 * On failure the gate returns human-readable problems that are fed back to
 * the synthesis prompt for regeneration (max 2 retries via conditional edge).
 */
import { z } from "zod";
import {
  ResearchBriefSchema,
  VerdictSchema,
  type ResearchBrief,
} from "@marketmind/shared";

/**
 * Lenient candidate shape: identical to ResearchBriefSchema except that a
 * claim may (invalidly) cite zero evidence IDs — that specific failure must
 * reach the gate as a "missing citation" problem, not a zod parse error, so
 * the regeneration feedback names the offending claim.
 */
const CandidateBriefSchema = z.object({
  ticker: z.string().min(1),
  question: z.string().min(1),
  thesis: z.string().min(1),
  keyRisks: z.array(z.string().min(1)).min(1),
  verdict: VerdictSchema,
  claims: z
    .array(
      z.object({
        claim: z.string().min(1),
        evidenceIds: z.array(z.string().min(1)),
      }),
    )
    .min(1),
});

export type GateResult =
  | { ok: true; brief: ResearchBrief }
  | { ok: false; problems: string[] };

/**
 * Validate a candidate brief against the brief schema and the set of evidence
 * IDs actually gathered in state. Pure — unit-tested with synthetic briefs.
 */
export function validateBriefCitations(
  candidate: unknown,
  knownEvidenceIds: ReadonlySet<string>,
): GateResult {
  const parsed = CandidateBriefSchema.safeParse(candidate);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `Schema violation at "${issue.path.join(".")}": ${issue.message}`,
    );
    return { ok: false, problems };
  }

  const problems: string[] = [];
  parsed.data.claims.forEach((row, i) => {
    const label = `Claim ${i + 1} ("${row.claim.slice(0, 80)}")`;
    if (row.evidenceIds.length === 0) {
      problems.push(`${label} cites no evidence — every claim needs at least one evidence ID.`);
      return;
    }
    for (const id of row.evidenceIds) {
      if (!knownEvidenceIds.has(id)) {
        problems.push(`${label} cites unknown evidence ID "${id}" — it does not exist in the gathered evidence.`);
      }
    }
  });

  if (problems.length > 0) return { ok: false, problems };
  // Every claim has ≥1 ID and all IDs resolve, so the strict schema must pass.
  return { ok: true, brief: ResearchBriefSchema.parse(parsed.data) };
}
