/**
 * Persistence for finished research briefs (DuckDB `briefs` table).
 *
 * Written by the API whenever a pipeline run passes the citation gate; read
 * by the dashboard's "latest briefs" view and replayed by the backtester
 * (milestone 7). `as_of` is the point-in-time recommendation date — live API
 * runs stamp today, historical seed runs will stamp past dates.
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import {
  StoredBriefSchema,
  type EvidenceItem,
  type ResearchBrief,
  type StoredBrief,
} from "@marketmind/shared";

export async function ensureBriefsTable(conn: DuckDBConnection): Promise<void> {
  await conn.run("CREATE SEQUENCE IF NOT EXISTS briefs_id_seq");
  await conn.run(`
    CREATE TABLE IF NOT EXISTS briefs (
      id            BIGINT    PRIMARY KEY DEFAULT nextval('briefs_id_seq'),
      ticker        VARCHAR   NOT NULL,
      question      VARCHAR   NOT NULL,
      as_of         DATE      NOT NULL,
      verdict       VARCHAR   NOT NULL,
      confidence    DOUBLE    NOT NULL,
      brief_json    VARCHAR   NOT NULL,
      evidence_json VARCHAR   NOT NULL,
      created_at    TIMESTAMP NOT NULL DEFAULT current_timestamp
    )
  `);
}

export interface NewBrief {
  brief: ResearchBrief;
  evidence: EvidenceItem[];
  /** Point-in-time date (YYYY-MM-DD); defaults to today in SQL when omitted. */
  asOf?: string;
}

/** Insert a finished brief and return its generated id. */
export async function insertBrief(conn: DuckDBConnection, row: NewBrief): Promise<number> {
  const { brief, evidence } = row;
  const reader = await conn.runAndReadAll(
    `INSERT INTO briefs (ticker, question, as_of, verdict, confidence, brief_json, evidence_json)
     VALUES (?, ?, coalesce(CAST(? AS DATE), current_date), ?, ?, ?, ?)
     RETURNING id`,
    [
      brief.ticker,
      brief.question,
      row.asOf ?? null,
      brief.verdict.label,
      brief.verdict.confidence,
      JSON.stringify(brief),
      JSON.stringify(evidence),
    ],
  );
  return Number(reader.getRows()[0]?.[0]);
}

export interface BriefQuery {
  ticker?: string;
  limit?: number;
}

/** Latest stored briefs, newest first, optionally filtered by ticker. */
export async function latestBriefs(
  conn: DuckDBConnection,
  query: BriefQuery = {},
): Promise<StoredBrief[]> {
  const limit = Math.min(100, Math.max(1, Math.trunc(query.limit ?? 20)));
  const where = query.ticker ? "WHERE ticker = ?" : "";
  const params = query.ticker ? [query.ticker, limit] : [limit];
  const reader = await conn.runAndReadAll(
    `SELECT id, ticker, question, strftime(as_of, '%Y-%m-%d'),
            strftime(created_at, '%Y-%m-%dT%H:%M:%S'), brief_json, evidence_json
     FROM briefs ${where}
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
    params,
  );
  return reader.getRows().map((row) =>
    StoredBriefSchema.parse({
      id: Number(row[0]),
      ticker: String(row[1]),
      question: String(row[2]),
      asOf: String(row[3]),
      createdAt: String(row[4]),
      brief: JSON.parse(String(row[5])),
      evidence: JSON.parse(String(row[6])),
    }),
  );
}
