/**
 * MarketMind research desk.
 *
 * Layout: masthead (wordmark + ticker search + account equity + ws status) →
 * live quote strip → desk grid (price chart | research pipeline) → paper
 * portfolio → rendered brief (once a run completes) → footer. Selecting a
 * ticker from search focuses the chart AND kicks off a research run; clicking
 * a quote tile just refocuses the chart. ONE WebSocket carries live quotes
 * and paper-portfolio snapshots (useQuotes).
 */
import { useCallback, useMemo, useState } from "react";
import { BacktestPanel } from "./components/BacktestPanel";
import { BriefView } from "./components/BriefView";
import { PipelinePanel } from "./components/PipelinePanel";
import { PortfolioPanel } from "./components/PortfolioPanel";
import { QuoteStrip } from "./components/QuoteStrip";
import { TickerSearch } from "./components/TickerSearch";
import { PricePanel } from "./components/PricePanel";
import { useQuotes } from "./hooks/useQuotes";
import { useResearch } from "./hooks/useResearch";

const DEFAULT_WATCHLIST = ["AAPL", "MSFT", "NVDA", "TSLA", "SPY"] as const;
const MAX_TILES = 6;

const STATUS_LABEL: Record<string, string> = {
  live: "quotes live",
  connecting: "connecting",
  reconnecting: "reconnecting",
};

export function App() {
  const [ticker, setTicker] = useState<string>("AAPL");
  const { run, start, cancel } = useResearch();

  const watchlist = useMemo(() => {
    const rest = DEFAULT_WATCHLIST.filter((t) => t !== ticker);
    return [ticker, ...rest].slice(0, MAX_TILES);
  }, [ticker]);

  const { quotes, status, portfolio } = useQuotes(watchlist);

  /** Search select: focus the ticker and immediately kick off research. */
  const handleSearchSelect = useCallback(
    (t: string) => {
      setTicker(t);
      start(t);
    },
    [start],
  );

  return (
    <div className="shell">
      <header className="masthead">
        <div className="wordmark">
          MARKET<span className="tick">MIND</span>
        </div>
        <div className="masthead-sub">multi-agent research desk</div>
        <TickerSearch onSelect={handleSearchSelect} />
        <div className="masthead-spacer" />
        {portfolio && (
          <div className="acct">
            <span className="acct-k">equity</span>
            <span className="acct-equity">
              ${portfolio.equity.toLocaleString([], { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </span>
            <span className="acct-pnl" data-dir={portfolio.totalPnl >= 0 ? "up" : "down"}>
              {portfolio.totalPnl >= 0 ? "+" : "−"}$
              {Math.abs(portfolio.totalPnl).toLocaleString([], {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })}
            </span>
          </div>
        )}
        <div className="conn" data-status={status}>
          <span className="conn-dot" />
          {STATUS_LABEL[status] ?? status}
        </div>
      </header>

      <QuoteStrip tickers={watchlist} quotes={quotes} selected={ticker} onSelect={setTicker} />

      <main className="desk">
        <PricePanel ticker={ticker} livePrice={quotes[ticker]?.price ?? null} />
        <PipelinePanel ticker={ticker} run={run} onRun={start} onCancel={cancel} />
      </main>

      <PortfolioPanel portfolio={portfolio} />

      <BacktestPanel />

      {run.brief && (
        <BriefView
          brief={run.brief}
          evidence={run.evidence}
          lastPrice={quotes[run.brief.ticker]?.price ?? null}
        />
      )}

      <footer className="foot">
        <span>DATA · STOOQ DAILY OHLCV · SEC EDGAR · GOOGLE NEWS RSS — NO MOCK DATA</span>
        <span>AGENTS · LANGGRAPH FAN-OUT → DEBATE → CITED SYNTHESIS · HAIKU / SONNET ROUTING</span>
      </footer>
    </div>
  );
}
