/**
 * Typed client for the MarketMind REST API. Vite proxies `/api` to the
 * server (see vite.config.ts), so all paths are relative.
 */
import {
  PriceHistorySchema,
  type Constituent,
  type PriceHistory,
  type PriceRange,
} from "@marketmind/shared";

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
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
