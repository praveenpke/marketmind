/**
 * Ticker search over the static S&P 500 universe (data/sp500.json) — pure
 * ranking logic, loaded once per process.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Constituent } from "@marketmind/shared";

const here = path.dirname(fileURLToPath(import.meta.url));
const UNIVERSE_PATH = path.resolve(here, "../data/sp500.json");

let cachedUniverse: Constituent[] | null = null;

/** The loader universe plus the index ETFs are all searchable tickers. */
export function loadUniverse(): Constituent[] {
  if (!cachedUniverse) {
    cachedUniverse = JSON.parse(fs.readFileSync(UNIVERSE_PATH, "utf8")) as Constituent[];
  }
  return cachedUniverse;
}

/**
 * Rank matches for a search box query: exact ticker, then ticker prefix,
 * then name substring — each tier keeps the universe's market-cap order.
 */
export function searchTickers(
  universe: readonly Constituent[],
  query: string,
  limit = 10,
): Constituent[] {
  const q = query.trim().toUpperCase();
  if (q === "") return [];
  const exact: Constituent[] = [];
  const prefix: Constituent[] = [];
  const name: Constituent[] = [];
  for (const c of universe) {
    const ticker = c.ticker.toUpperCase();
    if (ticker === q) exact.push(c);
    else if (ticker.startsWith(q)) prefix.push(c);
    else if (c.name.toUpperCase().includes(q)) name.push(c);
  }
  return [...exact, ...prefix, ...name].slice(0, limit);
}
