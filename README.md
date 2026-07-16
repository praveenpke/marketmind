<div align="center">

# 📊 MarketMind

### Multi-agent stock research copilot — three AI agents debate every stock, and **every claim must cite its source.**

[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![LangGraph.js](https://img.shields.io/badge/LangGraph.js-StateGraph-1c3c3c)](https://langchain-ai.github.io/langgraphjs/)
[![React](https://img.shields.io/badge/React-Vite-61dafb?logo=react&logoColor=white)](https://react.dev/)
[![DuckDB](https://img.shields.io/badge/DuckDB-5M%2B%20rows-fff000?logo=duckdb&logoColor=black)](https://duckdb.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

_A fundamentals agent reads SEC filings, a technicals agent runs SQL over 20+ years of prices, and a news agent scores sentiment — then they argue a bull-vs-bear case to a research brief where you can click through to the primary source behind every single claim._

</div>

![MarketMind dashboard](docs/screenshots/dashboard.png)

---

## Why this is interesting

- 🧠 **A real multi-agent debate, not a prompt chain.** Built on a genuine [LangGraph.js](https://langchain-ai.github.io/langgraphjs/) `StateGraph` — a router fans out to three evidence agents *in parallel*, they join, then a bull and a bear argue one rebuttal round each before synthesis. ([`pipeline/graph.ts`](packages/server/src/pipeline/graph.ts))
- 🔒 **Citations are enforced by code, not vibes.** Every claim in the brief must reference an evidence ID (a filing, a SQL query, or an article URL). A [zod](https://zod.dev/) gate **rejects and regenerates** any brief containing an uncited or dangling claim, up to 2 retries. ([`pipeline/citation-gate.ts`](packages/server/src/pipeline/citation-gate.ts))
- 🗃️ **5,000,000+ rows of real market data** in an embedded [DuckDB](https://duckdb.org/) analytical store — 20+ years of daily OHLCV, queried with SQL for returns, drawdowns, SMA crossovers, and volatility percentiles. Zero mock data anywhere.
- ⚡ **Live everything.** Real-time quotes stream over WebSockets, the research pipeline streams node-by-node progress over SSE, and paper-trade P&L updates on every tick.
- ⏳ **Point-in-time backtesting.** Replay agent recommendations against subsequent history with no lookahead, scored against a buy-and-hold SPY baseline (total return, max drawdown, Sharpe, win rate).
- 🔑 **Runs with zero API keys.** Quotes, charts, search, paper trading, and a rule-based backtest all work out of the box. Add an Anthropic key only to unlock the AI research pipeline.

## The agent pipeline

```mermaid
flowchart LR
    START([research :ticker]) --> R{{Router<br/>validate ticker}}
    R --> F[Fundamentals agent<br/>SEC EDGAR 10-K/10-Q]
    R --> T[Technicals agent<br/>SQL over DuckDB]
    R --> N[News agent<br/>headlines + sentiment]
    F --> J(( join ))
    T --> J
    N --> J
    J --> D[Debate node<br/>🐂 bull vs 🐻 bear<br/>cite evidence IDs only]
    D --> S[Synthesis node<br/>thesis · risks · verdict]
    S --> G{Citation gate<br/>every claim cited?}
    G -->|uncited / dangling claim| S
    G -->|clean| BRIEF([📄 Research brief<br/>with clickable citations])

    F -.evidence F#.-> J
    T -.evidence T#.-> J
    N -.evidence N#.-> J

    classDef agent fill:#12263a,stroke:#37d986,color:#dfe7f2;
    classDef gate fill:#2a1a2e,stroke:#f0b445,color:#dfe7f2;
    class F,T,N agent;
    class G,R gate;
```

Extraction/summarization steps run on **Claude Haiku** (cheap); the debate and synthesis run on **Claude Sonnet** (stronger) — per-node model routing through a single [`llm.ts`](packages/server/src/llm.ts) boundary.

## System shape

```mermaid
flowchart LR
    subgraph Browser
        UI[React dashboard<br/>Vite · TanStack Query · Recharts]
    end
    subgraph Server[Node.js · Express · TypeScript]
        API[REST + SSE]
        WS[WebSocket relay]
        GRAPH[LangGraph pipeline]
    end
    DB[(DuckDB<br/>5M+ price rows<br/>+ portfolio & briefs)]
    EXT[Stooq · SEC EDGAR<br/>Google News · Finnhub]

    UI <-->|SSE research stream| API
    UI <-->|live quotes / P&L| WS
    API --> GRAPH
    GRAPH --> DB
    GRAPH --> EXT
    WS --> EXT
    API --> DB
```

## Screenshots

| Research brief with cited claims | Paper trading | Backtest vs SPY |
|:---:|:---:|:---:|
| ![research](docs/screenshots/research-aapl.png) | ![portfolio](docs/screenshots/portfolio.png) | ![backtest](docs/screenshots/backtest.png) |

## Quickstart

**Prerequisites:** Node.js 20+ and npm.

```bash
# 1. Clone and install
git clone https://github.com/praveenpke/marketmind.git
cd marketmind
npm install

# 2. Configure keys (optional — the app runs keyless)
cp .env.example .env
#   Add ANTHROPIC_API_KEY to unlock the AI research pipeline.
#   FINNHUB_API_KEY is optional (Stooq polling is the keyless default).

# 3. Load market data into DuckDB
npm run load            # ~50 tickers + SPY (fast, ~500k rows) — great for a first run
#   npm run load -- --full   # the full S&P 500 universe, 5,000,000+ rows

# 4. Run the app (server + dashboard)
npm run dev
#   dashboard → http://localhost:5173   ·   api → http://localhost:5174
```

**Try it from the CLI too:**

```bash
npm run agent:technicals -- AAPL      # cited technical stats over DuckDB
npm run research -- AAPL              # full agent pipeline (needs ANTHROPIC_API_KEY)
npm run backtest -- --strategy sma-cross   # keyless backtest vs SPY on real data
```

## Data sources — all free, no mock data

| Source | Used for | Key required |
|---|---|---|
| [Stooq](https://stooq.com/) daily CSV (→ [Yahoo](https://finance.yahoo.com/) fallback) | 20+ years of OHLCV price history → DuckDB | No |
| [SEC EDGAR](https://www.sec.gov/edgar) full-text + XBRL company facts | Fundamentals: revenue, margins, debt, risk factors | No |
| [Google News RSS](https://news.google.com/) | Headlines for sentiment classification | No |
| [Finnhub](https://finnhub.io/) WebSocket | Real-time quotes (optional upgrade over Stooq polling) | Optional |
| [Anthropic Claude](https://www.anthropic.com/) | Agent extraction, debate, synthesis | For AI pipeline only |

## Resume claims → where in the code

| Claim | Where | How to verify |
|---|---|---|
| Multi-agent research pipeline (LangGraph StateGraph) | [`pipeline/graph.ts`](packages/server/src/pipeline/graph.ts) | `npm run research -- AAPL`; unit tests in `pipeline/pipeline.test.ts` assert parallel fan-out + retry edges |
| Fundamentals agent parsing SEC EDGAR filings | [`edgar/`](packages/server/src/edgar), [`agents/fundamentals.ts`](packages/server/src/agents/fundamentals.ts) | Live EDGAR fetch tests resolve CIK + real revenue figures with citations |
| Technicals agent over 20+ years, 5M+ rows in DuckDB | [`agents/technicals.ts`](packages/server/src/agents/technicals.ts), [`data/loader.ts`](packages/server/src/data/loader.ts) | `npm run load -- --full` prints a row count > 5,000,000; `npm run agent:technicals -- AAPL` |
| News/sentiment agent | [`news/`](packages/server/src/news), [`agents/news.ts`](packages/server/src/agents/news.ts) | Live Google News RSS fetch returns real dated headlines |
| Every claim cites a filing, price series, or article | [`pipeline/citation-gate.ts`](packages/server/src/pipeline/citation-gate.ts), [`shared/brief.ts`](packages/shared/src/brief.ts) | Gate tests reject uncited/dangling claims; brief schema enforces ≥1 evidence ID per claim |
| Real-time React dashboard, live quotes over WebSockets | [`web/`](packages/web), [`quotes/`](packages/server/src/quotes) | `npm run dev`, watch the quote strip tick |
| Paper trading with live P&L | [`portfolio/`](packages/server/src/portfolio), [`store/portfolio.ts`](packages/server/src/store/portfolio.ts), [`web/src/components/PortfolioPanel.tsx`](packages/web/src/components/PortfolioPanel.tsx) | Buy/sell in the UI; P&L flashes on each quote tick |
| Backtesting engine vs buy-and-hold SPY | [`backtest/engine.ts`](packages/server/src/backtest/engine.ts) | `npm run backtest -- --strategy sma-cross` reports return / drawdown / Sharpe / win rate |
| Point-in-time discipline (no lookahead) | [`backtest/seed-cli.ts`](packages/server/src/backtest/seed-cli.ts), as-of cutoffs in technicals/fundamentals | Recommendations fill at the *next* trading day's close |

## Architecture & tests

- **Monorepo** (npm workspaces): `packages/server` (Express + LangGraph + DuckDB + ws), `packages/web` (React), `packages/shared` (zod schemas + types).
- **Deep dive:** [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) walks the whole system milestone by milestone.
- **Tests** cover the highest-risk seams — EDGAR parsing, the DuckDB loader row counts, and the citation-enforcement gate:

```bash
npm test          # 126 tests across all workspaces
npm run typecheck  # strict TypeScript, all workspaces
```

## Roadmap

- [ ] Options-flow and insider-transaction agents
- [ ] Vector recall of past briefs so agents can reference prior theses
- [ ] Configurable debate depth (more rebuttal rounds)
- [ ] Walk-forward backtest with the full agent pipeline seeded across many as-of dates

## Contributing

Issues and PRs welcome — see the architecture doc to get oriented fast. If MarketMind is useful or interesting to you, **please ⭐ the repo** — it genuinely helps.

## License

[MIT](./LICENSE) © 2026 Praveen Emani
