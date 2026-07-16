/**
 * Daily OHLCV history sources for the loader.
 *
 * Primary: Stooq daily CSV export (https://stooq.com/q/d/l/?s=<sym>.us&i=d, keyless).
 * Stooq quirks handled here:
 *   - symbols are lowercase with a `.us` suffix; dots become dashes (BRK.B -> brk-b.us)
 *   - a JavaScript proof-of-work challenge page may front the endpoint; we solve it
 *     (SHA-256 nonce + POST /__verify) and retry with the issued cookie
 *   - "Exceeded the daily hits limit" / "Access denied" responses (source-level denial)
 *   - "No data" / empty responses (ticker-level, e.g. delisted)
 *
 * Fallback: Yahoo Finance v8 chart API (keyless JSON, full daily history via range=max).
 * Used automatically when Stooq denies the whole source, so the loader still ingests
 * real market data with zero keys. No mock data anywhere.
 */
import { createHash } from "node:crypto";

export interface DailyBar {
  date: string; // YYYY-MM-DD
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type FetchDailyResult =
  | { kind: "ok"; bars: DailyBar[] }
  | { kind: "empty" } // no data for this ticker; skip and continue
  | { kind: "source-denied"; reason: string }; // whole source unusable; switch source

export interface DailyHistorySource {
  readonly name: string;
  fetchDaily(ticker: string): Promise<FetchDailyResult>;
}

export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

// ---------------------------------------------------------------------------
// Symbol mapping
// ---------------------------------------------------------------------------

/** AAPL -> aapl.us, BRK.B -> brk-b.us */
export function toStooqSymbol(ticker: string): string {
  return `${ticker.toLowerCase().replace(/\./g, "-")}.us`;
}

/** AAPL -> AAPL, BRK.B -> BRK-B */
export function toYahooSymbol(ticker: string): string {
  return ticker.replace(/\./g, "-");
}

// ---------------------------------------------------------------------------
// Stooq CSV parsing
// ---------------------------------------------------------------------------

export type StooqParseResult =
  | { kind: "ok"; bars: DailyBar[] }
  | { kind: "empty" }
  | { kind: "denied"; reason: string }
  | { kind: "challenge" };

/** Classify + parse a raw Stooq daily-CSV response body. */
export function parseStooqCsv(body: string): StooqParseResult {
  const trimmed = body.trim();
  if (trimmed === "" || /^no data/i.test(trimmed)) return { kind: "empty" };
  if (/^access denied/i.test(trimmed)) return { kind: "denied", reason: "Access denied" };
  if (/exceeded the daily hits limit/i.test(trimmed)) {
    return { kind: "denied", reason: "Exceeded the daily hits limit" };
  }
  if (trimmed.startsWith("<")) return { kind: "challenge" };
  if (!/^Date,Open,High,Low,Close/i.test(trimmed)) {
    return { kind: "denied", reason: `Unrecognized response: ${trimmed.slice(0, 80)}` };
  }

  const lines = trimmed.split(/\r?\n/);
  const bars: DailyBar[] = [];
  for (const line of lines.slice(1)) {
    if (line.trim() === "") continue;
    const [date, open, high, low, close, volume] = line.split(",");
    if (!date || !open || !high || !low || !close) continue;
    const bar: DailyBar = {
      date,
      open: Number(open),
      high: Number(high),
      low: Number(low),
      close: Number(close),
      // Some Stooq series omit the volume column or leave it blank.
      volume: volume ? Number(volume) : 0,
    };
    if ([bar.open, bar.high, bar.low, bar.close, bar.volume].some(Number.isNaN)) continue;
    bars.push(bar);
  }
  return bars.length > 0 ? { kind: "ok", bars } : { kind: "empty" };
}

// ---------------------------------------------------------------------------
// Stooq proof-of-work challenge
// ---------------------------------------------------------------------------

/** Brute-force the nonce n such that sha256(challenge + n) starts with `difficulty` zeros. */
export function solvePow(challenge: string, difficulty: number): number {
  const target = "0".repeat(difficulty);
  for (let n = 0; ; n++) {
    const hex = createHash("sha256").update(`${challenge}${n}`).digest("hex");
    if (hex.startsWith(target)) return n;
  }
}

export function extractChallenge(html: string): { challenge: string; difficulty: number } | null {
  const c = /const c="([^"]+)"/.exec(html);
  const d = /,d=(\d+)/.exec(html);
  if (!c?.[1] || !d?.[1]) return null;
  return { challenge: c[1], difficulty: Number(d[1]) };
}

export class StooqSource implements DailyHistorySource {
  readonly name = "stooq";
  private cookie: string | null = null;

  async fetchDaily(ticker: string): Promise<FetchDailyResult> {
    const url = `https://stooq.com/q/d/l/?s=${toStooqSymbol(ticker)}&i=d`;
    let body = await this.get(url);
    let parsed = parseStooqCsv(body);

    if (parsed.kind === "challenge") {
      const solved = await this.solveChallenge(body);
      if (!solved) return { kind: "source-denied", reason: "could not solve Stooq JS challenge" };
      body = await this.get(url);
      parsed = parseStooqCsv(body);
      if (parsed.kind === "challenge") {
        return { kind: "source-denied", reason: "Stooq JS challenge loop" };
      }
    }

    if (parsed.kind === "denied") return { kind: "source-denied", reason: parsed.reason };
    if (parsed.kind === "empty") return { kind: "empty" };
    return { kind: "ok", bars: parsed.bars };
  }

  private async get(url: string): Promise<string> {
    const res = await fetch(url, {
      headers: {
        "User-Agent": BROWSER_UA,
        ...(this.cookie ? { Cookie: this.cookie } : {}),
      },
    });
    return res.text();
  }

  /** Solve the SHA-256 PoW challenge page and store the issued auth cookie. */
  private async solveChallenge(html: string): Promise<boolean> {
    const parsedChallenge = extractChallenge(html);
    if (!parsedChallenge) return false;
    const nonce = solvePow(parsedChallenge.challenge, parsedChallenge.difficulty);
    const res = await fetch("https://stooq.com/__verify", {
      method: "POST",
      headers: {
        "User-Agent": BROWSER_UA,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: `c=${encodeURIComponent(parsedChallenge.challenge)}&n=${nonce}`,
    });
    const setCookie = res.headers.getSetCookie?.() ?? [];
    const auth = setCookie.map((c) => c.split(";")[0]).filter(Boolean);
    if (!res.ok || auth.length === 0) return false;
    this.cookie = auth.join("; ");
    return true;
  }
}

// ---------------------------------------------------------------------------
// Yahoo Finance fallback
// ---------------------------------------------------------------------------

interface YahooChartResponse {
  chart?: {
    error?: { code?: string; description?: string } | null;
    result?: Array<{
      timestamp?: number[];
      indicators?: {
        quote?: Array<{
          open?: Array<number | null>;
          high?: Array<number | null>;
          low?: Array<number | null>;
          close?: Array<number | null>;
          volume?: Array<number | null>;
        }>;
      };
    }> | null;
  };
}

/** Convert a Yahoo v8 chart payload to daily bars, skipping null bars (halted days). */
export function parseYahooChart(payload: YahooChartResponse): DailyBar[] {
  const result = payload.chart?.result?.[0];
  const timestamps = result?.timestamp ?? [];
  const quote = result?.indicators?.quote?.[0];
  if (!quote) return [];
  const bars: DailyBar[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const ts = timestamps[i];
    const open = quote.open?.[i];
    const high = quote.high?.[i];
    const low = quote.low?.[i];
    const close = quote.close?.[i];
    if (ts == null || open == null || high == null || low == null || close == null) continue;
    bars.push({
      date: new Date(ts * 1000).toISOString().slice(0, 10),
      open,
      high,
      low,
      close,
      volume: quote.volume?.[i] ?? 0,
    });
  }
  return bars;
}

export class YahooSource implements DailyHistorySource {
  readonly name = "yahoo";

  async fetchDaily(ticker: string): Promise<FetchDailyResult> {
    const sym = encodeURIComponent(toYahooSymbol(ticker));
    // Note: `range=max` silently ignores `interval=1d`; explicit period1/period2
    // epoch bounds are required to get full daily history.
    const period2 = Math.floor(Date.now() / 1000);
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?period1=0&period2=${period2}&interval=1d`;
    const res = await fetch(url, { headers: { "User-Agent": BROWSER_UA } });
    if (res.status === 404) return { kind: "empty" };
    if (res.status === 401 || res.status === 403) {
      return { kind: "source-denied", reason: `Yahoo HTTP ${res.status}` };
    }
    if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} for ${ticker}`); // transient -> retried
    const payload = (await res.json()) as YahooChartResponse;
    if (payload.chart?.error) return { kind: "empty" };
    const bars = parseYahooChart(payload);
    return bars.length > 0 ? { kind: "ok", bars } : { kind: "empty" };
  }
}
