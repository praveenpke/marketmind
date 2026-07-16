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
