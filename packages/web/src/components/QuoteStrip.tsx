/**
 * Live quote strip: one tile per watched ticker, fed by the `/ws/quotes`
 * WebSocket (useQuotes). Prices flash green/red on each tick; clicking a
 * tile focuses the chart on that ticker.
 */
import type { LiveQuote } from "../hooks/useQuotes";

export interface QuoteStripProps {
  tickers: readonly string[];
  quotes: Record<string, LiveQuote>;
  selected: string;
  onSelect: (ticker: string) => void;
}

type TickDir = "up" | "down" | "flat";

function tickDir(q: LiveQuote): TickDir {
  if (q.prevPrice === null || q.price === q.prevPrice) return "flat";
  return q.price > q.prevPrice ? "up" : "down";
}

const ARROW: Record<TickDir, string> = { up: "▲", down: "▼", flat: "·" };

export function QuoteStrip({ tickers, quotes, selected, onSelect }: QuoteStripProps) {
  return (
    <div className="quote-strip">
      {tickers.map((ticker) => {
        const q = quotes[ticker];
        return (
          <button
            key={ticker}
            type="button"
            className="quote-tile"
            data-selected={ticker === selected}
            onClick={() => onSelect(ticker)}
          >
            <span className="qt">
              {ticker}
              <span className="src">{q ? q.source : "ws"}</span>
            </span>
            {q ? (
              <>
                {/* key restarts the flash animation on every new tick */}
                <span className="quote-price" data-dir={tickDir(q)} key={q.timestamp}>
                  {q.price.toFixed(2)} <span className="arrow">{ARROW[tickDir(q)]}</span>
                </span>
                <span className="quote-time">
                  {new Date(q.timestamp).toLocaleTimeString([], { hour12: false })}
                </span>
              </>
            ) : (
              <span className="quote-waiting">awaiting tick…</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
