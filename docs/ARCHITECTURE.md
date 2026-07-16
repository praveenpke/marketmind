# MarketMind Architecture

Multi-agent stock research copilot. TypeScript monorepo (npm workspaces):

```
marketmind/
  packages/
    server/        # Express + LangGraph pipeline + DuckDB + ws
    web/           # React dashboard (Vite + TanStack Query + Recharts)
    shared/        # zod schemas + types shared across both
  data/            # DuckDB file + raw CSV staging (gitignored)
  docs/            # this file
```

## Milestone 1 — scaffold + data loader

### Monorepo scaffold

- **Root** `package.json` defines workspaces and cross-workspace scripts:
  `dev` (server + web via concurrently), `build`, `test`, `typecheck`, `load`.
- **TypeScript strict** everywhere via a shared `tsconfig.base.json`
  (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`).
- **`packages/shared`** exports zod schemas consumed by both sides:
  `PriceBarSchema`, `ConstituentSchema`, `QuoteSchema`.
- **`packages/server/src/llm.ts`** is the ONE shared LLM client module. It reads
  `ANTHROPIC_API_KEY` from the repo-root `.env` (lazily — keyless paths like the
  loader never require it) and routes models per pipeline role: Haiku
  (`claude-haiku-4-5-20251001`) for extraction/summarization, Sonnet
  (`claude-sonnet-4-6`) for debate and synthesis. No other file may construct an
  Anthropic client.

### Data loader (`packages/server/src/data/loader.ts`, `npm run load`)

Downloads daily OHLCV history for the S&P 500 universe into `data/raw/`
staging CSVs, then ingests into DuckDB at `data/marketmind.duckdb`:

- `prices(ticker VARCHAR, date DATE, open/high/low/close DOUBLE, volume BIGINT)`
- `load_log(ticker PK, source, row_count, loaded_at)` — makes reruns idempotent
  (already-logged tickers are skipped, so interrupted runs resume).

Modes: `--subset N` (default 50, largest caps first) and `--full` (all
constituents + SPY/QQQ/DIA/IWM index ETFs, targeting >5,000,000 rows). The
loader always prints the total `prices` row count at the end.

**Universe:** `packages/server/src/data/sp500.json` — static constituent
snapshot (ticker + name) from the public `datasets/s-and-p-500-companies`
dataset (derived from Wikipedia's "List of S&P 500 companies"), fetched
2026-07-16, ordered approximately largest-market-cap-first.

**Source chain (`sources.ts`)** — pluggable `DailyHistorySource` interface with
automatic failover; zero keys, zero mock data:

1. **Stooq** (`https://stooq.com/q/d/l/?s=<sym>.us&i=d`) — the primary, per
   spec. Handles Stooq quirks: lowercase `.us` symbols with dots mapped to
   dashes (`BRK.B` → `brk-b.us`), "No data"/empty responses, "Exceeded the
   daily hits limit", and Stooq's JavaScript proof-of-work interstitial (we
   solve the SHA-256 nonce, POST `/__verify`, and reuse the issued cookie).
2. **Yahoo Finance chart API** (keyless JSON,
   `period1=0&period2=<now>&interval=1d` for full daily history) — automatic
   fallback when Stooq denies the entire source. As of 2026-07-16, Stooq's CSV
   export endpoints return `Access denied` for this network **even to a real
   Chromium browser** (verified via Playwright; regular Stooq pages load fine),
   so real runs currently ingest via Yahoo. The Stooq path stays first in the
   chain and will be used automatically wherever it isn't blocked.

Politeness: ~300ms throttle between requests; 3 retries with exponential
backoff on transient failures. Both sources normalize to a common staging CSV
(`date,open,high,low,close,volume`) which DuckDB ingests with explicit column
types via `read_csv`.

**Verified run (2026-07-16, subset 50):** `TOTAL ROWS IN prices: 494,025`,
50 distinct tickers, dates 1970-01-02 → 2026-07-15.

Unit tests (`sources.test.ts`, vitest): symbol mapping, Stooq CSV parsing and
response classification (empty / limit / denied / challenge), PoW solving, and
Yahoo chart payload conversion with null-bar skipping.

## Milestone 2 — technicals agent (CLI-invocable)

### Shared citation schemas (`packages/shared/src/citations.ts`)

`CitationSchema` is a zod discriminated union on `type`, reused by every agent
and by the synthesis citation gate later:

- `filing` — `{ accessionNumber, url, snippet }` (fundamentals agent).
- `price-series` — `{ sql, dateRange: { start, end } }` (technicals agent).
  The SQL embeds the ticker literal, so every citation is copy-paste runnable
  against the DuckDB file.
- `article` — `{ url, headline, publishedAt? }` (news/sentiment agent).

### Technicals agent (`packages/server/src/agents/technicals.ts`)

Pure SQL computation over the `prices` table — **no LLM involved**. Exports
`computeTechnicals(conn, ticker)` (takes an injected `DuckDBConnection`, so
tests run it against in-memory DuckDB) and `openMarketDb()` (opens
`data/marketmind.duckdb` **read-only**, safe alongside a running server).
Output is validated with `TechnicalsReportSchema`
(`packages/shared/src/technicals.ts`); every stat is `{ value, citation }`:

- **Returns 1m/6m/1y/5y** — latest close vs the last close on or before
  `latest - INTERVAL`; `value: null` when history is shorter than the window
  (the citation still records the searched range).
- **Max drawdown** — running-peak window (`max(close) OVER (ORDER BY date)`),
  worst `close/peak - 1`, with peak/trough dates and closes.
- **52-week range** — `max(high)` / `min(low)` over the trailing 52 weeks plus
  `positionInRange` (0 = at the low, 1 = at the high).
- **SMA 50/200** — trailing window averages, crossover state
  (`golden`/`death`/`neutral`/`insufficient-data`) and the most recent date
  the 50/200 relationship flipped (via `sign()` + `lag()`).
- **Realized volatility** — 30-bar rolling `stddev_samp` of daily log returns,
  annualized (× √252), plus its percentile vs the ticker's own full 30d-vol
  history.

Ticker input is validated against `^[A-Z0-9.\-]{1,10}$` before any SQL is
built (this is what makes the embedded literal injection-safe). Missing
tickers throw a clear error listing how to load them and which tickers are
currently in the DB.

**CLI:** `npm run agent:technicals -- AAPL` (root or server workspace) prints
the full cited report as pretty JSON via `agents/technicals-cli.ts`.

Unit tests (`agents/technicals.test.ts`, vitest, 8 tests): synthetic fixtures
in an in-memory DuckDB verify the return math, null returns for short
histories, drawdown peak/trough detection, 52-week window exclusion of older
bars, SMA values + death-cross date, volatility value vs a JS-computed
stddev and percentile, the missing-ticker error, and ticker validation.

**Verified run (2026-07-16):** `AAPL` asOf 2026-07-15 — 1y return +56.6%,
max drawdown −82.2% (1991-04-02 → 1997-12-23), 52w position 0.99, golden
cross; `MSFT` — death cross since 2026-01-21, 30d vol 0.365 (75.4th
percentile of its own history).

## Fundamentals agent (milestone 3, node 2)

`packages/server/src/edgar/` is a deterministic SEC EDGAR layer:
ticker→CIK via `company_tickers.json`, latest 10-K/10-Q metadata via the
submissions API, revenue/margins/debt from XBRL company facts, and Risk
Factors/MD&A section text from the primary filing document (150ms-throttled
client with the SEC-required User-Agent).
`packages/server/src/agents/fundamentals.ts` composes it with a haiku
extraction stage (per-node routing via `llm.ts`): year-over-year risk-factor
deltas between the two latest 10-Ks and an MD&A summary. Every fact —
deterministic or LLM-extracted — carries a
`{ source: { accessionNumber, url, snippet } }` filing citation (shared
`FilingCitationSchema`); the report is validated by
`FundamentalsReportSchema`. Live integration tests hit real EDGAR for AAPL
and MSFT (`edgar.test.ts`); LLM plumbing is verified with synthetic objects
only (`fundamentals.test.ts`).

## News/sentiment agent (milestone 3, node 4)

`packages/server/src/news/*` + `agents/news.ts`. Headlines via a
`HeadlineSource` interface: keyless Google News RSS (default;
fast-xml-parser, RFC-822→ISO dates, source-suffix stripping) or Finnhub
company-news when `FINNHUB_API_KEY` is set. Pure curation (last-30-days
filter, URL+title dedupe, newest-first cap 20) and pure aggregation
(distribution, mean, 7-day-half-life recency-weighted score, ±0.15 overall
threshold). Per-article classification is batched (10/call) through the
shared `llm.ts` Haiku client with an injectable classifier for tests. Output
is a zod-validated `NewsReport`; every article carries an
`{ type: 'article' }` citation. Live smoke check:
`npx tsx src/news/headlines-cli.ts AAPL`.

## Milestone 3 — LangGraph research pipeline (debate + cited brief)

`packages/server/src/pipeline/graph.ts` is a real `@langchain/langgraph`
`StateGraph` over Annotation-based state
`{ ticker, question, fundamentals, technicals, sentiment, evidence,
debateTranscript, brief, briefAttempts, briefProblems }`:

```
                 ┌─ fundamentals-agent ─┐
START → router ──┼─ technicals-agent  ──┼─(join)─ debate → synthesis → END
                 └─ news-agent        ──┘             ↺ citation gate,
                                                        ≤2 retries
```

- **Router** validates the ticker: price history in DuckDB (`prices` count)
  and/or a resolvable SEC EDGAR filer — either suffices; neither is a clear
  error. It then fans out over three unconditional edges (**true parallel
  fan-out**), joined by `addEdge([...agents], "debate")`.
- **Evidence IDs** (`pipeline/evidence.ts`): each agent's report is flattened
  into `EvidenceItem`s with stable IDs — `F#` fundamentals, `T#` technicals,
  `N#` news — appended to `state.evidence` via a concat reducer (safe under
  the parallel fan-out because prefixes can't collide). Each item pairs a
  human-readable `statement` with its shared-schema `citation` (the
  fundamentals wrapper key is `source`, technicals/news use `citation`; the
  builders normalize both into `EvidenceItem.citation`).
- **Debate node** (Sonnet via `getModel("debate")`): bull opening → bear
  opening → bull rebuttal → bear rebuttal, each a structured-output turn
  `{ argument, citedEvidenceIds }` grounded ONLY in the evidence dossier —
  arguments cite evidence IDs, never raw facts.
- **Synthesis node** (Sonnet): produces the brief — thesis, key risks,
  verdict (bullish/neutral/bearish + confidence 0..1) and a claims table.
- **Citation gate** (`pipeline/citation-gate.ts`, pure logic):
  `validateBriefCitations(candidate, knownEvidenceIds)` rejects any claim
  with zero evidence IDs or a dangling ID and returns human-readable
  problems. A conditional edge loops synthesis back with the problems as
  prompt feedback (max 2 retries), then throws. `ResearchBriefSchema`
  (shared `brief.ts`) structurally guarantees `evidenceIds.min(1)` per claim.
- **Streaming:** `streamResearch(graph, { ticker, question? })` yields one
  `{ node, update }` event per completed node (LangGraph "updates" mode) —
  the milestone-4 API bridges this straight to SSE. `runResearch` returns the
  final state.

**CLI:** `npm run research -- AAPL ["question"]` streams node-by-node
progress, then prints the brief with its claims table and citation footnotes.

**Keyless behavior (verified 2026-07-16):** with no `ANTHROPIC_API_KEY`, the
router validates AAPL (prices + SEC filer), the technicals node streams 8
real cited evidence items (T1–T8, e.g. "1-year return +56.6%" with its exact
SQL + date range), and the run fails at the LLM boundary with the single
clear error `ANTHROPIC_API_KEY missing — add it to .env`.

Unit tests (`pipeline/pipeline.test.ts`, 9 tests): the citation gate against
synthetic briefs (valid / uncited claim / dangling ID / malformed shape /
multiple problems), the evidence-ID builders over synthetic reports, and
graph compilation + structure (nodes, parallel fan-out edges, synthesis retry
loop) against in-memory DuckDB.
