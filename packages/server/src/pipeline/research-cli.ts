/**
 * CLI entry for the full research pipeline.
 *
 * Usage:  npm run research -- AAPL ["custom question"]
 *
 * Streams node-by-node progress as the LangGraph pipeline runs, then prints
 * the final research brief with its claims table and citation footnotes.
 * Requires ANTHROPIC_API_KEY in .env for the LLM nodes; router + technicals
 * run keyless.
 */
import type { EvidenceItem, ResearchBrief } from "@marketmind/shared";
import {
  createResearchGraph,
  streamResearch,
  type ResearchStateType,
} from "./graph.js";

const ticker = process.argv[2];
const question = process.argv[3];
if (!ticker) {
  console.error('Usage: npm run research -- <TICKER> ["question"]   e.g. npm run research -- AAPL');
  process.exit(1);
}

function summarize(node: string, update: Partial<ResearchStateType>): string {
  switch (node) {
    case "router":
      return `ticker ${update.ticker} validated (prices: ${update.hasPrices}, SEC filer: ${update.hasFiler}) — question: "${update.question}"`;
    case "fundamentals-agent": {
      const r = update.fundamentals;
      if (!r) return "skipped (not an SEC filer)";
      return `${r.entityName} — ${r.annualRevenue.length} FY revenue rows, ${r.riskFactorDeltas.length} risk deltas, ${update.evidence?.length ?? 0} evidence items`;
    }
    case "technicals-agent": {
      const r = update.technicals;
      if (!r) return "skipped (no price history loaded)";
      const oneYear = r.returns["1y"]?.value;
      return (
        `asOf ${r.asOf} — 1y return ${oneYear !== null && oneYear !== undefined ? `${(oneYear * 100).toFixed(1)}%` : "n/a"}, ` +
        `52w position ${(r.week52.value.positionInRange * 100).toFixed(0)}%, ` +
        `${r.sma.value.crossover} cross, ${update.evidence?.length ?? 0} evidence items`
      );
    }
    case "news-agent": {
      const r = update.sentiment;
      if (!r) return "no report";
      return `${r.articleCount} articles via ${r.sourceName} — overall ${r.overall} (recency-weighted ${r.recencyWeightedScore?.toFixed(2) ?? "n/a"})`;
    }
    case "debate":
      return (update.debateTranscript ?? [])
        .map((t) => `${t.role} ${t.phase} cites [${t.citedEvidenceIds.join(", ")}]`)
        .join("; ");
    case "synthesis":
      if (update.brief) return `brief accepted by citation gate — verdict ${update.brief.verdict.label} (${update.brief.verdict.confidence})`;
      return `citation gate REJECTED brief (attempt ${update.briefAttempts}) — retrying: ${(update.briefProblems ?? []).join(" | ")}`;
    default:
      return JSON.stringify(update).slice(0, 200);
  }
}

function printBrief(brief: ResearchBrief, evidence: EvidenceItem[]): void {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const line = "=".repeat(72);
  console.log(`\n${line}\nRESEARCH BRIEF — ${brief.ticker}\n${line}`);
  console.log(`Question: ${brief.question}\n`);
  console.log(`THESIS\n${brief.thesis}\n`);
  console.log(`VERDICT: ${brief.verdict.label.toUpperCase()} (confidence ${brief.verdict.confidence})\n`);
  console.log("KEY RISKS");
  for (const risk of brief.keyRisks) console.log(`  - ${risk}`);
  console.log("\nCLAIMS");
  for (const row of brief.claims) console.log(`  [${row.evidenceIds.join(", ")}] ${row.claim}`);
  console.log("\nCITATIONS");
  const cited = new Set(brief.claims.flatMap((c) => c.evidenceIds));
  for (const id of [...cited].sort()) {
    const item = byId.get(id);
    if (!item) continue;
    const c = item.citation;
    const ref =
      c.type === "filing"
        ? `${c.url} (accession ${c.accessionNumber})`
        : c.type === "article"
          ? `${c.url}`
          : `SQL over prices ${c.dateRange.start}..${c.dateRange.end}`;
    console.log(`  ${id}: ${ref}`);
  }
}

try {
  const graph = await createResearchGraph();
  const evidence: EvidenceItem[] = [];
  let brief: ResearchBrief | null = null;

  const input = question === undefined ? { ticker } : { ticker, question };
  for await (const event of streamResearch(graph, input)) {
    if (event.update.evidence) evidence.push(...event.update.evidence);
    if (event.update.brief) brief = event.update.brief;
    console.log(`[${new Date().toISOString()}] node=${event.node}: ${summarize(event.node, event.update)}`);
  }

  if (brief) {
    printBrief(brief, evidence);
  } else {
    console.error("Pipeline finished without an accepted brief.");
    process.exit(1);
  }
} catch (error) {
  console.error(`\nPIPELINE ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
