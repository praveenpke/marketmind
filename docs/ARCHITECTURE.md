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

## Milestone 4 — Express API + SSE streaming + WebSocket quote relay

`npm run dev:server` (tsx watch, `PORT` env, default 5174) boots ONE HTTP
server (`packages/server/src/index.ts`) hosting both the Express API and the
`/ws/quotes` WebSocket.

**DuckDB single-writer note:** the server opens `data/marketmind.duckdb`
through a single **read-write** `DuckDBInstance` (two connections from it:
one injected into the research graph via `createResearchGraph({ db })`, one
for API reads + brief writes). DuckDB allows only one writer per file and a
second instance in the same process hits the file lock, so this replaces the
graph's default read-only open. Paper trading (milestone 6) will write through
the same instance. While the server runs, separate processes (research CLI,
loader) cannot open the DB file.

### Express API (`src/api/`)

- **`POST /api/research/:ticker`** — runs the LangGraph pipeline and streams
  SSE (body optionally `{ "question": "..." }`). Protocol (shared zod schemas
  in `shared/src/research-stream.ts`): `event: progress` frames
  `{ node, status: started|finished|retrying, evidenceAdded, detail }`, then
  terminal `event: brief` `{ brief, evidence }` (full pool for footnotes) or
  `event: error` `{ message }`. `api/sse.ts` is the pure bridge:
  `ResearchSseSession` infers "started" events from the graph topology
  (router → 3 parallel agents; debate starts only when all three finish;
  synthesis restarts on a citation-gate `retrying`), accumulates evidence, and
  `formatSseFrame` serializes to the wire. Pipeline rejections mid-stream
  (e.g. the keyless `ANTHROPIC_API_KEY missing — add it to .env`) become a
  clean `error` event. Accepted briefs are persisted (see below).
- **`GET /api/prices/:ticker?range=1m|6m|1y|5y|max&points=N`** — chart
  history downsampled **in DuckDB** (`api/prices.ts`): rows in range are
  split into ≤N buckets (N clamped 10–2000, default 500), each aggregated to
  one candle (open = first, high/low = extremes, close = last, volume = sum).
- **`GET /api/tickers?q=`** — search over `sp500.json` (`api/search.ts`):
  exact ticker → ticker prefix → name substring, market-cap order per tier.
- **`GET /api/briefs?ticker=&limit=`** — latest stored briefs, newest first.
- **`GET /api/health`** — liveness.

### Brief persistence (`src/store/briefs.ts`)

DuckDB `briefs` table (sequence id, ticker, question, `as_of DATE`, verdict,
confidence, brief/evidence JSON, created_at). The API stamps `as_of = today`;
the milestone-7 backtester will replay these rows and its point-in-time seed
runs will set past `as_of` dates. Read back as zod-validated `StoredBrief`s.

### WebSocket quote relay (`src/quotes/`)

`attachQuoteRelay(server, source)` serves `/ws/quotes`. Client sends
`{ type: "subscribe"|"unsubscribe", tickers: [...] }`; server replies
`{ type: "subscribed", tickers }` acks, `{ type: "quote", quote }` ticks and
`{ type: "error", message }` (shared schemas in `shared/src/quotes.ts`).
Subscriptions are reference-counted across clients, so the underlying source
only tracks tickers someone is watching.

`QuoteSource` (`quotes/source.ts`) has two implementations emitting the
identical `Quote` shape `{ ticker, price, timestamp, source }`:

1. **`FinnhubSource`** (`quotes/finnhub.ts`) — real `wss://ws.finnhub.io`
   trades when `FINNHUB_API_KEY` is set; reconnects with capped exponential
   backoff and re-subscribes on reconnect. (Never live-tested — no key.)
2. **`StooqPollingSource`** (`quotes/stooq-poll.ts`) — keyless default:
   polls Stooq server-side every 15s (immediate first poll per new ticker,
   250ms gap between tickers, non-overlapping cycles). Stooq **retired the
   `/q/l/` snapshot-CSV endpoint** (404 on stooq.com and stooq.pl as of
   2026-07-16, even with a solved challenge cookie — verified live), so the
   poller fetches the quote page `/q/?s=<sym>` and parses the stable
   `id=aq_<sym>_*` fields (`ct` current/extended trade, falling back to `c4`
   session close), reusing the loader's SHA-256 PoW challenge solver + cookie.

**Smoke client:** `npm run quotes:watch -- AAPL MSFT [--count N]`
(`quotes/quotes-cli.ts`) subscribes over a real socket and exits after N
quotes.

**Verified live (2026-07-16, keyless):** SSE for AAPL streamed router
started/finished → 3 agents started → technicals finished (`evidenceAdded: 8`)
→ `error {"message":"ANTHROPIC_API_KEY missing — add it to .env"}`; prices +
search + briefs endpoints returned real data; the ws client received real
Stooq quotes (`AAPL 327.555`, `MSFT 399.96`) including a second 15s poll
cycle.

Unit tests (28 new, all synthetic inputs): SSE frame serialization + the full
session topology including the retry loop (`api/api.test.ts`), search
ranking, DuckDB downsampling on generated bars, Finnhub/Stooq quote message
shaping (`quotes/quotes.test.ts`), and the briefs store round-trip against
in-memory DuckDB (`store/briefs.test.ts`).

## Milestone 5 — React dashboard (research view + live quotes)

`packages/web` — Vite + React 19 + TanStack Query + Recharts, no UI library.
`npm run dev` at the root runs server (5174) + web (5173) concurrently; Vite
proxies `/api` and `/ws` (with `ws: true`) to the server, so the browser talks
to one origin.

**Styling:** a single hand-written `src/styles.css` — dark financial-terminal
aesthetic (deep blue-black chrome, amber/green/red signal colors, faint
blueprint grid, mono data typography + an editorial serif for the brief prose).
Fonts via Google Fonts in `index.html` (Martian Mono / Spline Sans Mono /
Newsreader).

**Data layer (`src/lib/`, `src/hooks/`):**

- `lib/sse.ts` — fetch-based SSE parser. `EventSource` is GET-only and the
  research endpoint is `POST`, so `streamSse(url, body, signal)` POSTs with
  `fetch` and incrementally parses `text/event-stream` frames off the
  `ReadableStream`, yielding `{ event, data }` messages. Aborting the signal
  cancels the server-side pipeline run.
- `hooks/useResearch.ts` — one research run as a state machine
  (`idle → streaming → done|error`): folds `progress` events into a per-node
  timeline (started/finished/retrying, cumulative `evidenceAdded`, latest
  detail) and captures the terminal `brief` (+ full evidence pool) or `error`.
- `hooks/useQuotes.ts` — ONE native WebSocket to `/ws/quotes` for the whole
  dashboard: diffs subscribe/unsubscribe as the watchlist changes, reconnects
  with capped exponential backoff (resubscribing on reconnect), tracks each
  ticker's previous price to drive up/down tick flashes.
- `lib/api.ts` + TanStack Query — typed REST calls (`/api/tickers`,
  `/api/prices`) with zod validation of responses via `@marketmind/shared`.

**Components (`src/components/`):**

- `TickerSearch` — debounced (200ms) search over `/api/tickers?q=` with
  keyboard navigation; selecting a result focuses the ticker AND kicks off a
  research run.
- `QuoteStrip` — one tile per watched ticker (selected + defaults, max 6);
  prices flash green/red per tick, show source (stooq/finnhub) + tick time.
- `PricePanel` — Recharts area chart over `/api/prices/:ticker` with a
  1M/6M/1Y/5Y/MAX range switcher, OHLCV tooltip, and range change badge.
- `PipelinePanel` — run controls (optional question) + the live node timeline
  (queued/running/done/retrying + per-node evidence counts) mirroring the
  LangGraph topology. A terminal `ANTHROPIC_API_KEY` error renders a friendly
  setup callout showing exactly what to put in `.env`; other errors render an
  error box.
- `BriefView` — thesis, verdict badge with confidence meter, key risks, and
  the claims table where each row expands into footnotes: EDGAR filings and
  news articles link out, technicals show the exact runnable DuckDB SQL +
  date range. A collapsible appendix lists the full evidence pool.

**Verified live (2026-07-16, keyless, via Playwright — see
`scripts/verify-dashboard.mjs` and `docs/screenshots/`):** real Stooq quotes
in the strip (AAPL 328.11, MSFT 398.18, NVDA 210.22, TSLA 392.38, SPY 752.78),
ws status "live", AAPL 1Y chart from 251 real DuckDB bars, search "apple" →
AAPL kicked off an SSE run that streamed router done → technicals done
(+8 evidence) → fundamentals/news running → missing-key setup callout.

## Milestone 6 — paper trading (live P&L over the quote relay)

Virtual **$100k** account; market orders fill server-side at the latest live
quote. Zero mock data: fills price off the same keyless Stooq poller (or
Finnhub socket when keyed) that feeds the dashboard.

**Server:**

- `portfolio/math.ts` — pure position math (unit-tested with synthetic
  fills): buys re-weight a running **average cost**; sells realize
  `qty × (price − avgCost)` and keep `avgCost` on the remainder;
  `computeSnapshot` marks open lots to the latest quotes (cost basis when a
  ticker hasn't ticked yet) and totals cash/market value/equity/P&L.
- `portfolio/engine.ts` — `PaperTradingEngine`: in-memory account + latest-
  quote cache, write-through persistence, and a promise queue so concurrent
  HTTP trades can't oversell. A trade on a cold ticker retains it on the feed
  and waits for its first tick (Stooq polls new tickers immediately, ~1–3s;
  503 after 12s). Overspend/oversell reject with clear messages → **400s**.
- `quotes/feed.ts` — `QuoteFeed`, the refcounting that used to live inside
  the ws relay, now shared: the relay retains tickers per subscribed client
  AND the engine retains every held ticker — so P&L keeps recomputing on each
  tick even with no dashboard open, and one consumer's unsubscribe can't kill
  the other's stream.
- `store/portfolio.ts` — DuckDB tables `paper_account` (one row: cash,
  starting cash, realized P&L), `paper_positions` (ticker, qty, avg cost),
  `paper_trades` (append-only fills). Same single read-write instance as
  everything else (new connection injected in `index.ts`); the engine reloads
  state from these tables on boot and re-retains held tickers.
- API: `POST /api/trade` `{ ticker, side, quantity }` → `{ trade, portfolio }`
  (400 invalid/overspend/oversell, 503 no quote); `GET /api/portfolio` →
  snapshot + recent fills.
- ws: the relay pushes `{ type: "portfolio", portfolio }` on the existing
  `/ws/quotes` socket — on connect, after every fill, and whenever a held
  ticker ticks.

**Web:** `useQuotes` now also carries the portfolio snapshot (still ONE
WebSocket); masthead gains a live equity + total-P&L readout; `TradeTicket`
(whole-share buy/sell with live cost estimate, inline fill/reject notes)
renders on both the chart panel and the research brief; `PortfolioPanel`
(panel 04) shows account stats, a positions table whose unrealized-P&L cells
flash on every server push, and the fill history (refetched only when
`tradeCount` changes).

**Verified live (2026-07-16, keyless):** real buys/sells over curl filled at
live Stooq quotes (AAPL @ 328.105, MSFT @ 398.175), portfolio JSON evolved
across 5 fills (cash $100,000 → $76,921.43, 40 AAPL + 25 MSFT), guards
answered 400 ("Cannot sell 9999 MSFT — only 25 shares held", "Insufficient
cash: … $21,022,500.00 but only $80,202.48"), state survived a server
restart, and a Playwright-driven buy through the UI ticket produced
`docs/screenshots/portfolio.png`. 15 new vitest cases cover the fill math and
the engine (in-memory DuckDB + synthetic quote source).
