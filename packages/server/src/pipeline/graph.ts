/**
 * MarketMind research pipeline — a real LangGraph StateGraph.
 *
 *                        ┌─ fundamentals ─┐
 *   START → router ──────┼─ technicals  ──┼──(join)── debate → synthesis ─→ END
 *                        └─ news        ──┘                       ↺ (citation
 *                                                                    gate, ≤2
 *                                                                    retries)
 *
 * - Router validates the ticker (price history in DuckDB and/or an SEC EDGAR
 *   filer) and fans out to the three agents as TRUE parallel edges.
 * - Each agent writes its report plus flat `EvidenceItem`s with stable IDs
 *   (F#/T#/N#) into state via a concat reducer.
 * - Debate (Sonnet): bull opening → bear opening → bull rebuttal → bear
 *   rebuttal, each turn citing evidence IDs only.
 * - Synthesis (Sonnet): produces the brief; the pure citation gate rejects it
 *   if any claim lacks a citation or cites a dangling ID, and a conditional
 *   edge loops back with the problems as feedback (max 2 retries).
 *
 * Streaming: `streamResearch()` yields one event per completed node — the API
 * layer bridges this to SSE.
 */
import { z } from "zod";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import type { DuckDBConnection } from "@duckdb/node-api";
import {
  DebateTurnSchema,
  VerdictLabelSchema,
  type DebateTurn,
  type EvidenceItem,
  type FundamentalsReport,
  type NewsReport,
  type ResearchBrief,
  type TechnicalsReport,
} from "@marketmind/shared";
import { computeFundamentals } from "../agents/fundamentals.js";
import { analyzeNews } from "../agents/news.js";
import { computeTechnicals, openMarketDb } from "../agents/technicals.js";
import { resolveCik } from "../edgar/cik.js";
import { getModel } from "../llm.js";
import { validateBriefCitations } from "./citation-gate.js";
import { fundamentalsEvidence, newsEvidence, technicalsEvidence } from "./evidence.js";

const TICKER_RE = /^[A-Z0-9.\-]{1,10}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Max regenerations after a citation-gate rejection (per spec). */
export const MAX_BRIEF_RETRIES = 2;

const last = <T>(_prev: T, next: T): T => next;

export const ResearchState = Annotation.Root({
  ticker: Annotation<string>,
  question: Annotation<string>({ reducer: last, default: () => "" }),
  /**
   * Point-in-time cutoff (YYYY-MM-DD) for historical seed runs; null = live.
   * When set, technicals SQL is hard-cut to bars ≤ asOf, fundamentals only
   * sees filings/facts filed ≤ asOf, and the news agent is skipped (Google
   * News RSS has no historical archive — fetching today's headlines for a
   * past date would be lookahead contamination).
   */
  asOf: Annotation<string | null>({ reducer: last, default: () => null }),
  /** Set by the router: does the ticker have price history in DuckDB? */
  hasPrices: Annotation<boolean>({ reducer: last, default: () => false }),
  /** Set by the router: is the ticker an SEC EDGAR filer? */
  hasFiler: Annotation<boolean>({ reducer: last, default: () => false }),
  fundamentals: Annotation<FundamentalsReport | null>({ reducer: last, default: () => null }),
  technicals: Annotation<TechnicalsReport | null>({ reducer: last, default: () => null }),
  sentiment: Annotation<NewsReport | null>({ reducer: last, default: () => null }),
  /** Flat evidence pool — parallel agent nodes each append their items. */
  evidence: Annotation<EvidenceItem[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  debateTranscript: Annotation<DebateTurn[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  brief: Annotation<ResearchBrief | null>({ reducer: last, default: () => null }),
  /** Citation-gate bookkeeping for the retry loop. */
  briefAttempts: Annotation<number>({ reducer: last, default: () => 0 }),
  briefProblems: Annotation<string[]>({ reducer: last, default: () => [] }),
});

export type ResearchStateType = typeof ResearchState.State;
export type ResearchStateUpdate = typeof ResearchState.Update;

// ---------------------------------------------------------------------------
// Prompt helpers (pure)
// ---------------------------------------------------------------------------

function evidenceDossier(evidence: EvidenceItem[]): string {
  if (evidence.length === 0) return "(no evidence gathered)";
  return evidence.map((e) => `${e.id} [${e.kind}]: ${e.statement}`).join("\n");
}

function transcriptText(turns: DebateTurn[]): string {
  return turns
    .map(
      (t) =>
        `${t.role.toUpperCase()} (${t.phase}) [cites ${t.citedEvidenceIds.join(", ")}]:\n${t.argument}`,
    )
    .join("\n\n");
}

function sentimentContext(sentiment: NewsReport | null): string {
  if (!sentiment || sentiment.articleCount === 0) return "No recent news coverage was found.";
  const rw =
    sentiment.recencyWeightedScore !== null ? sentiment.recencyWeightedScore.toFixed(2) : "n/a";
  return (
    `Aggregate news sentiment over the last ${sentiment.windowDays} days: ${sentiment.overall} ` +
    `(recency-weighted score ${rw}; ${sentiment.distribution.bullish} bullish / ` +
    `${sentiment.distribution.bearish} bearish / ${sentiment.distribution.neutral} neutral ` +
    `across ${sentiment.articleCount} articles). Cite individual N# items, not this aggregate.`
  );
}

// ---------------------------------------------------------------------------
// LLM output schemas (debate + synthesis)
// ---------------------------------------------------------------------------

const DebateTurnOutputSchema = z.object({
  argument: z
    .string()
    .min(1)
    .describe("The argument, 3-6 sentences, grounded ONLY in the listed evidence"),
  citedEvidenceIds: z
    .array(z.string().min(1))
    .min(1)
    .describe("Evidence IDs (e.g. F1, T3, N2) this argument relies on"),
});

const BriefOutputSchema = z.object({
  thesis: z.string().min(1).describe("2-4 sentence investment thesis answering the question"),
  keyRisks: z.array(z.string().min(1)).min(1).max(6).describe("The most material risks"),
  verdict: z.object({
    label: VerdictLabelSchema,
    confidence: z.number().min(0).max(1).describe("0 = coin flip, 1 = maximum conviction"),
  }),
  claims: z
    .array(
      z.object({
        claim: z.string().min(1).describe("One specific, checkable claim"),
        evidenceIds: z
          .array(z.string().min(1))
          .describe("Evidence IDs backing the claim — REQUIRED, at least one"),
      }),
    )
    .min(3)
    .max(15)
    .describe("The claims table: every factual claim behind the thesis and risks"),
});

// ---------------------------------------------------------------------------
// Graph factory
// ---------------------------------------------------------------------------

export interface ResearchGraphOptions {
  /** Injected DuckDB connection (tests); defaults to the loaded market DB. */
  db?: DuckDBConnection;
}

/** Build the compiled research graph around an open DuckDB connection. */
export function buildResearchGraph(conn: DuckDBConnection) {
  async function tickerHasPrices(ticker: string, asOf: string | null): Promise<boolean> {
    const cutoff = asOf ? ` AND date <= DATE '${asOf}'` : "";
    const reader = await conn.runAndReadAll(
      `SELECT count(*) FROM prices WHERE ticker = '${ticker}'${cutoff}`,
    );
    const count = reader.getRows()[0]?.[0];
    return typeof count === "bigint" ? count > 0n : Number(count) > 0;
  }

  /** 1. Router — validate the ticker, then fan out. */
  async function router(state: ResearchStateType): Promise<ResearchStateUpdate> {
    const ticker = state.ticker.trim().toUpperCase();
    if (!TICKER_RE.test(ticker)) {
      throw new Error(
        `Invalid ticker "${state.ticker}" — expected 1-10 characters from A-Z, 0-9, "." or "-".`,
      );
    }
    if (state.asOf !== null && !DATE_RE.test(state.asOf)) {
      throw new Error(`Invalid as-of date "${state.asOf}" — expected YYYY-MM-DD.`);
    }
    const hasPrices = await tickerHasPrices(ticker, state.asOf);
    let hasFiler = false;
    try {
      await resolveCik(ticker);
      hasFiler = true;
    } catch (error) {
      // Only "no such SEC filer" is a validation result; network failures propagate.
      if (!(error instanceof Error && error.message.includes("not found in SEC company_tickers.json"))) {
        throw error;
      }
    }
    if (!hasPrices && !hasFiler) {
      throw new Error(
        `Unknown ticker "${ticker}": no price history in DuckDB (run "npm run load") ` +
          `and no SEC EDGAR filer with that symbol.`,
      );
    }
    return {
      ticker,
      hasPrices,
      hasFiler,
      question: state.question.trim() || `Is ${ticker} an attractive investment right now?`,
    };
  }

  /** 2. Fundamentals agent (EDGAR + Haiku extraction). */
  async function fundamentalsNode(state: ResearchStateType): Promise<ResearchStateUpdate> {
    if (!state.hasFiler) return { fundamentals: null };
    const report = await computeFundamentals(
      state.ticker,
      state.asOf !== null ? { asOf: state.asOf } : {},
    );
    return { fundamentals: report, evidence: fundamentalsEvidence(report) };
  }

  /** 3. Technicals agent (pure SQL over DuckDB). */
  async function technicalsNode(state: ResearchStateType): Promise<ResearchStateUpdate> {
    if (!state.hasPrices) return { technicals: null };
    const report = await computeTechnicals(conn, state.ticker, state.asOf ?? undefined);
    return { technicals: report, evidence: technicalsEvidence(report) };
  }

  /** 4. News/sentiment agent (Google News RSS or Finnhub + Haiku). */
  async function newsNode(state: ResearchStateType): Promise<ResearchStateUpdate> {
    // Point-in-time honesty: neither Google News RSS nor Finnhub's free tier
    // serves a historical archive, so for as-of runs we SKIP news entirely
    // rather than pretend today's headlines existed on the as-of date.
    if (state.asOf !== null) return { sentiment: null };
    const report = await analyzeNews(state.ticker);
    return { sentiment: report, evidence: newsEvidence(report) };
  }

  /** 6. Debate — bull vs bear over the shared evidence pool, one rebuttal each. */
  async function debateNode(state: ResearchStateType): Promise<ResearchStateUpdate> {
    if (state.evidence.length === 0) {
      throw new Error(
        `No evidence was gathered for ${state.ticker} — cannot run the debate.`,
      );
    }
    const model = getModel("debate").withStructuredOutput(DebateTurnOutputSchema, {
      name: "debate_turn",
    });
    const knownIds = new Set(state.evidence.map((e) => e.id));
    const dossier = evidenceDossier(state.evidence);
    const system =
      `You are debating the question: "${state.question}" about ${state.ticker}. ` +
      `Argue ONLY from the numbered evidence below — no outside knowledge, no invented facts. ` +
      `Cite the evidence IDs you rely on.\n\n${sentimentContext(state.sentiment)}\n\n` +
      `EVIDENCE:\n${dossier}`;

    const transcript: DebateTurn[] = [];
    const takeTurn = async (role: DebateTurn["role"], phase: DebateTurn["phase"]) => {
      const stance =
        role === "bull"
          ? "You are the BULL: make the strongest evidence-based case FOR the stock."
          : "You are the BEAR: make the strongest evidence-based case AGAINST the stock.";
      const task =
        phase === "opening"
          ? "Give your opening argument."
          : "Give your rebuttal: directly counter the other side's strongest points.";
      const prior = transcript.length > 0 ? `\n\nDEBATE SO FAR:\n${transcriptText(transcript)}` : "";
      const out = await model.invoke([
        ["system", system],
        ["human", `${stance} ${task}${prior}`],
      ]);
      // Keep only IDs that resolve; fall back to the raw list if none do so
      // the transcript stays honest about what the model actually cited.
      const valid = out.citedEvidenceIds.filter((id) => knownIds.has(id));
      transcript.push(
        DebateTurnSchema.parse({
          role,
          phase,
          argument: out.argument,
          citedEvidenceIds: valid.length > 0 ? valid : out.citedEvidenceIds,
        }),
      );
    };

    await takeTurn("bull", "opening");
    await takeTurn("bear", "opening");
    await takeTurn("bull", "rebuttal");
    await takeTurn("bear", "rebuttal");
    return { debateTranscript: transcript };
  }

  /** 7. Synthesis — the cited brief, checked by the citation gate. */
  async function synthesisNode(state: ResearchStateType): Promise<ResearchStateUpdate> {
    const model = getModel("synthesis").withStructuredOutput(BriefOutputSchema, {
      name: "research_brief",
    });
    const feedback =
      state.briefProblems.length > 0
        ? `\n\nYOUR PREVIOUS BRIEF WAS REJECTED by the citation gate. Fix these problems:\n` +
          state.briefProblems.map((p) => `- ${p}`).join("\n")
        : "";
    const out = await model.invoke([
      [
        "system",
        `You are the lead analyst synthesizing a research brief on ${state.ticker} for the ` +
          `question: "${state.question}". Use ONLY the numbered evidence and the debate below. ` +
          `Every row of the claims table MUST cite at least one evidence ID that appears in the ` +
          `evidence list — a claim without a valid citation will be rejected.\n\n` +
          `EVIDENCE:\n${evidenceDossier(state.evidence)}`,
      ],
      [
        "human",
        `DEBATE TRANSCRIPT:\n${transcriptText(state.debateTranscript)}\n\n` +
          `Produce the brief: thesis, key risks, verdict (bullish/neutral/bearish with ` +
          `confidence), and the claims table.${feedback}`,
      ],
    ]);

    const knownIds = new Set(state.evidence.map((e) => e.id));
    const result = validateBriefCitations(
      { ticker: state.ticker, question: state.question, ...out },
      knownIds,
    );
    if (result.ok) return { brief: result.brief, briefProblems: [] };
    return { briefAttempts: state.briefAttempts + 1, briefProblems: result.problems };
  }

  /** Conditional edge: accept the brief, retry synthesis, or give up. */
  function routeAfterSynthesis(state: ResearchStateType): "synthesis" | typeof END {
    if (state.brief) return END;
    if (state.briefAttempts <= MAX_BRIEF_RETRIES) return "synthesis";
    throw new Error(
      `Citation gate rejected the brief ${state.briefAttempts} times ` +
        `(max ${MAX_BRIEF_RETRIES} retries). Last problems:\n` +
        state.briefProblems.map((p) => `- ${p}`).join("\n"),
    );
  }

  return new StateGraph(ResearchState)
    .addNode("router", router)
    .addNode("fundamentals-agent", fundamentalsNode)
    .addNode("technicals-agent", technicalsNode)
    .addNode("news-agent", newsNode)
    .addNode("debate", debateNode)
    .addNode("synthesis", synthesisNode)
    .addEdge(START, "router")
    // 5. TRUE parallel fan-out: three unconditional edges from the router …
    .addEdge("router", "fundamentals-agent")
    .addEdge("router", "technicals-agent")
    .addEdge("router", "news-agent")
    // … joined: debate waits for ALL three agents.
    .addEdge(["fundamentals-agent", "technicals-agent", "news-agent"], "debate")
    .addEdge("debate", "synthesis")
    .addConditionalEdges("synthesis", routeAfterSynthesis, ["synthesis", END])
    .compile();
}

export type ResearchGraph = ReturnType<typeof buildResearchGraph>;

/** Build the research graph against the loaded market DB (read-only). */
export async function createResearchGraph(
  options: ResearchGraphOptions = {},
): Promise<ResearchGraph> {
  const conn = options.db ?? (await openMarketDb());
  return buildResearchGraph(conn);
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

export interface ResearchStreamEvent {
  /** The node that just completed, e.g. "router", "technicals", "synthesis". */
  node: string;
  /** The state update that node wrote (plain values, not merged state). */
  update: Partial<ResearchStateType>;
}

export interface ResearchInput {
  ticker: string;
  question?: string;
  /** Point-in-time cutoff (YYYY-MM-DD) for historical seed runs. */
  asOf?: string;
}

/**
 * Run the pipeline and yield one event per completed node (LangGraph
 * "updates" stream mode). The API layer bridges these events to SSE.
 */
export async function* streamResearch(
  graph: ResearchGraph,
  input: ResearchInput,
): AsyncGenerator<ResearchStreamEvent> {
  const stream = await graph.stream(
    { ticker: input.ticker, question: input.question ?? "", asOf: input.asOf ?? null },
    { streamMode: "updates" },
  );
  for await (const chunk of stream) {
    for (const [node, update] of Object.entries(chunk)) {
      yield { node, update: update as Partial<ResearchStateType> };
    }
  }
}

/** Run the pipeline to completion and return the final state. */
export async function runResearch(
  graph: ResearchGraph,
  input: ResearchInput,
): Promise<ResearchStateType> {
  return graph.invoke({
    ticker: input.ticker,
    question: input.question ?? "",
    asOf: input.asOf ?? null,
  });
}
