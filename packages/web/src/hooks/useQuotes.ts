/**
 * Live quotes + paper-portfolio snapshots over the server's `/ws/quotes`
 * WebSocket relay.
 *
 * One native WebSocket for the whole dashboard: subscribes to the given
 * tickers, diffs subscriptions when the set changes, and reconnects with
 * capped exponential backoff (resubscribing to the full set on reconnect).
 * The server also pushes `portfolio` messages on this socket — on connect, on
 * every fill, and as held tickers tick — so live P&L needs no polling.
 */
import { useEffect, useRef, useState } from "react";
import { QuoteRelayMessageSchema, type PortfolioSnapshot, type Quote } from "@marketmind/shared";

export interface LiveQuote extends Quote {
  /** Previous tick's price (null on the first tick) — drives up/down flashes. */
  prevPrice: number | null;
}

export type SocketStatus = "connecting" | "live" | "reconnecting";

export interface QuotesState {
  quotes: Record<string, LiveQuote>;
  status: SocketStatus;
  /** Latest paper-trading snapshot pushed by the server (null before the first). */
  portfolio: PortfolioSnapshot | null;
}

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 15_000;

export function useQuotes(tickers: readonly string[]): QuotesState {
  const [quotes, setQuotes] = useState<Record<string, LiveQuote>>({});
  const [status, setStatus] = useState<SocketStatus>("connecting");
  const [portfolio, setPortfolio] = useState<PortfolioSnapshot | null>(null);

  // The socket lifecycle effect reads the latest wanted set from a ref so it
  // doesn't have to tear the connection down when the watchlist changes.
  const wantedRef = useRef<Set<string>>(new Set());
  const socketRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let disposed = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const connect = (): void => {
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${location.host}/ws/quotes`);
      socketRef.current = ws;

      ws.onopen = () => {
        attempt = 0;
        setStatus("live");
        const wanted = [...wantedRef.current];
        if (wanted.length > 0) ws.send(JSON.stringify({ type: "subscribe", tickers: wanted }));
      };

      ws.onmessage = (ev: MessageEvent<string>) => {
        const parsed = QuoteRelayMessageSchema.safeParse(JSON.parse(ev.data));
        if (!parsed.success) return;
        if (parsed.data.type === "quote") {
          const quote = parsed.data.quote;
          setQuotes((prev) => ({
            ...prev,
            [quote.ticker]: { ...quote, prevPrice: prev[quote.ticker]?.price ?? null },
          }));
        } else if (parsed.data.type === "portfolio") {
          setPortfolio(parsed.data.portfolio);
        }
      };

      ws.onclose = () => {
        if (disposed) return;
        setStatus("reconnecting");
        const delay = Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_CAP_MS);
        attempt++;
        retryTimer = setTimeout(connect, delay);
      };
      ws.onerror = () => ws.close();
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      socketRef.current?.close();
    };
  }, []);

  // Diff the wanted ticker set against the previous one on every change.
  useEffect(() => {
    const next = new Set(tickers.map((t) => t.toUpperCase()));
    const prev = wantedRef.current;
    const add = [...next].filter((t) => !prev.has(t));
    const remove = [...prev].filter((t) => !next.has(t));
    wantedRef.current = next;

    const ws = socketRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      if (add.length > 0) ws.send(JSON.stringify({ type: "subscribe", tickers: add }));
      if (remove.length > 0) ws.send(JSON.stringify({ type: "unsubscribe", tickers: remove }));
    }
  }, [tickers]);

  return { quotes, status, portfolio };
}
