/**
 * Keyless quote source: poll Stooq snapshots server-side every 15s and relay
 * them over the same WebSocket interface as Finnhub.
 *
 * Stooq retired its `/q/l/` snapshot-CSV endpoint (404 as of 2026-07-16, on
 * both stooq.com and stooq.pl, even with a solved challenge cookie), so we
 * poll the quote page `/q/?s=<sym>` instead: it embeds the live quote in
 * stable `id=aq_<sym>_*` elements (`ct` = current/extended-hours trade,
 * `c4` = last session close). Same PoW challenge handling as the history
 * loader (see data/sources.ts), one cookie reused across polls.
 */
import { QuoteSchema, type Quote } from "@marketmind/shared";
import { BROWSER_UA, extractChallenge, solvePow, toStooqSymbol } from "../data/sources.js";
import type { QuoteListener, QuoteSource } from "./source.js";

export const STOOQ_POLL_INTERVAL_MS = 15_000;
const PER_REQUEST_GAP_MS = 250;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Extract the latest price for a symbol from a Stooq quote page. Prefers the
 * current/extended-hours trade (`_ct`) and falls back to the last session
 * close (`_c4`). Returns null when neither field parses.
 */
export function parseStooqQuotePage(html: string, stooqSymbol: string): number | null {
  const sym = escapeRe(stooqSymbol);
  for (const field of ["ct", "c4"]) {
    const re = new RegExp(`id=["']?aq_${sym}_${field}["']?[^>]*>([0-9][0-9.,]*)`, "i");
    const match = re.exec(html);
    if (match?.[1]) {
      const price = Number(match[1].replace(/,/g, ""));
      if (Number.isFinite(price) && price > 0) return price;
    }
  }
  return null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class StooqPollingSource implements QuoteSource {
  readonly name = "stooq";
  private readonly tickers = new Set<string>();
  private readonly listeners = new Set<QuoteListener>();
  private timer: NodeJS.Timeout | null = null;
  private cookie: string | null = null;
  private polling = false;
  private stopped = false;

  constructor(
    private readonly intervalMs: number = STOOQ_POLL_INTERVAL_MS,
    private readonly log: (msg: string) => void = (msg) => console.warn(`[stooq] ${msg}`),
  ) {}

  subscribe(ticker: string): void {
    const t = ticker.toUpperCase();
    if (this.tickers.has(t)) return;
    this.tickers.add(t);
    // Poll the new ticker immediately so subscribers see a quote right away
    // instead of waiting for the next 15s cycle.
    void this.pollOne(t);
    if (!this.timer) {
      this.timer = setInterval(() => void this.pollAll(), this.intervalMs);
    }
  }

  unsubscribe(ticker: string): void {
    this.tickers.delete(ticker.toUpperCase());
    if (this.tickers.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  onQuote(listener: QuoteListener): void {
    this.listeners.add(listener);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.tickers.clear();
  }

  private async pollAll(): Promise<void> {
    if (this.polling) return; // never overlap slow cycles
    this.polling = true;
    try {
      for (const ticker of [...this.tickers]) {
        if (this.stopped) return;
        await this.pollOne(ticker);
        await sleep(PER_REQUEST_GAP_MS); // be polite to the keyless endpoint
      }
    } finally {
      this.polling = false;
    }
  }

  private async pollOne(ticker: string): Promise<void> {
    try {
      const sym = toStooqSymbol(ticker);
      const html = await this.getQuotePage(sym);
      const price = parseStooqQuotePage(html, sym);
      if (price === null) {
        this.log(`no quote found on page for ${ticker} (${sym})`);
        return;
      }
      const quote: Quote = QuoteSchema.parse({
        ticker,
        price,
        timestamp: Date.now(),
        source: "stooq",
      });
      for (const listener of this.listeners) listener(quote);
    } catch (error) {
      this.log(`poll failed for ${ticker}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** GET the quote page, solving Stooq's SHA-256 PoW interstitial when served. */
  private async getQuotePage(sym: string): Promise<string> {
    const url = `https://stooq.com/q/?s=${sym}`;
    let body = await this.get(url);
    const challenge = extractChallenge(body);
    if (challenge) {
      const nonce = solvePow(challenge.challenge, challenge.difficulty);
      const res = await fetch("https://stooq.com/__verify", {
        method: "POST",
        headers: { "User-Agent": BROWSER_UA, "Content-Type": "application/x-www-form-urlencoded" },
        body: `c=${encodeURIComponent(challenge.challenge)}&n=${nonce}`,
      });
      const cookies = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]);
      const auth = cookies.filter((c): c is string => Boolean(c));
      if (!res.ok || auth.length === 0) throw new Error("could not solve Stooq JS challenge");
      this.cookie = auth.join("; ");
      body = await this.get(url);
    }
    return body;
  }

  private async get(url: string): Promise<string> {
    const res = await fetch(url, {
      headers: { "User-Agent": BROWSER_UA, ...(this.cookie ? { Cookie: this.cookie } : {}) },
    });
    return res.text();
  }
}
