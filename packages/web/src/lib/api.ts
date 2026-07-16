/**
 * Typed client for the MarketMind REST API. Vite proxies `/api` to the
 * server (see vite.config.ts), so all paths are relative.
 */
import {
  BacktestResultSchema,
  PortfolioResponseSchema,
  PriceHistorySchema,
  TradeResponseSchema,
  type BacktestResult,
  type BacktestStrategy,
  type Constituent,
  type PortfolioResponse,
  type PriceHistory,
  type PriceRange,
  type TradeRequest,
  type TradeResponse,
} from "@marketmind/shared";

async function parseOrThrow<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
}

async function getJson<T>(url: string): Promise<T> {
  return parseOrThrow<T>(await fetch(url));
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return parseOrThrow<T>(res);
}

/** GET /api/tickers?q= — ranked ticker search over the S&P 500 universe. */
export async function searchTickers(query: string): Promise<Constituent[]> {
  const { results } = await getJson<{ query: string; results: Constituent[] }>(
    `/api/tickers?q=${encodeURIComponent(query)}`,
  );
  return results;
}

/** GET /api/prices/:ticker — downsampled OHLCV history for the chart. */
export async function fetchPriceHistory(ticker: string, range: PriceRange): Promise<PriceHistory> {
  const raw = await getJson<unknown>(
    `/api/prices/${encodeURIComponent(ticker)}?range=${range}&points=500`,
  );
  return PriceHistorySchema.parse(raw);
}

/** GET /api/portfolio — paper-trading account snapshot + recent fills. */
export async function fetchPortfolio(): Promise<PortfolioResponse> {
  return PortfolioResponseSchema.parse(await getJson<unknown>("/api/portfolio"));
}

/** POST /api/trade — market order at the latest live quote. */
export async function submitTrade(request: TradeRequest): Promise<TradeResponse> {
  return TradeResponseSchema.parse(await postJson<unknown>("/api/trade", request));
}

/** GET /api/backtest — replay a strategy's recommendations vs buy-and-hold SPY. */
export async function fetchBacktest(
  strategy: BacktestStrategy,
  tickers?: string[],
): Promise<BacktestResult> {
  const params = new URLSearchParams({ strategy });
  if (tickers && tickers.length > 0) params.set("tickers", tickers.join(","));
  return BacktestResultSchema.parse(await getJson<unknown>(`/api/backtest?${params.toString()}`));
}
