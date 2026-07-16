/**
 * Debounced ticker search over `GET /api/tickers?q=` with keyboard
 * navigation. Selecting a result focuses the dashboard on that ticker and
 * kicks off a research run (see App.tsx).
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { searchTickers } from "../lib/api";

const TICKER_SHAPE = /^[A-Za-z0-9.\-]{1,10}$/;

export interface TickerSearchProps {
  onSelect: (ticker: string) => void;
}

export function TickerSearch({ onSelect }: TickerSearchProps) {
  const [text, setText] = useState("");
  const [focused, setFocused] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);

  const query = useDebouncedValue(text.trim(), 200);
  const { data: results = [] } = useQuery({
    queryKey: ["tickers", query],
    queryFn: () => searchTickers(query),
    enabled: query !== "",
    staleTime: 5 * 60_000,
  });

  const open = focused && text.trim() !== "";
  const active = Math.min(activeIdx, Math.max(results.length - 1, 0));

  const choose = (ticker: string): void => {
    onSelect(ticker.toUpperCase());
    setText("");
    setActiveIdx(0);
    setFocused(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => Math.min(i + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      const hit = results[active];
      if (hit) choose(hit.ticker);
      // Not in the S&P universe but shaped like a ticker? Try it anyway —
      // the loader can fetch any Stooq symbol on demand.
      else if (TICKER_SHAPE.test(text.trim())) choose(text.trim());
    } else if (e.key === "Escape") {
      setFocused(false);
    }
  };

  return (
    <div className="search">
      <span className="search-glyph">⌕</span>
      <input
        type="text"
        placeholder="Search ticker or company — e.g. AAPL, Nvidia"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setActiveIdx(0);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={onKeyDown}
        spellCheck={false}
        aria-label="Search tickers"
      />
      {open && (
        <div className="search-results">
          {results.length === 0 ? (
            <div className="search-empty">
              No matches in the S&amp;P 500 universe — press Enter to try “{text.trim().toUpperCase()}” anyway.
            </div>
          ) : (
            results.slice(0, 8).map((r, i) => (
              <button
                key={r.ticker}
                type="button"
                className="search-result"
                data-active={i === active}
                // onMouseDown so the click wins the race against input blur.
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(r.ticker);
                }}
                onMouseEnter={() => setActiveIdx(i)}
              >
                <span className="rt">{r.ticker}</span>
                <span className="rn">{r.name}</span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
