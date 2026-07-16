/**
 * Ticker -> CIK resolution via the SEC's official company_tickers.json
 * mapping (keyless). The table is fetched once per process and cached.
 */
import { edgarJson } from "./client.js";

const COMPANY_TICKERS_URL = "https://www.sec.gov/files/company_tickers.json";

interface CompanyTickerEntry {
  cik_str: number;
  ticker: string;
  title: string;
}

export interface CikRecord {
  /** Zero-padded 10-digit CIK, the shape EDGAR's JSON APIs expect. */
  cik: string;
  ticker: string;
  title: string;
}

/** 320193 -> "0000320193" */
export function padCik(cik: number | string): string {
  return String(cik).padStart(10, "0");
}

let tableByTicker: Map<string, CikRecord> | null = null;

async function loadTable(): Promise<Map<string, CikRecord>> {
  if (!tableByTicker) {
    const raw = await edgarJson<Record<string, CompanyTickerEntry>>(COMPANY_TICKERS_URL);
    const map = new Map<string, CikRecord>();
    for (const entry of Object.values(raw)) {
      const ticker = entry.ticker.toUpperCase();
      // The file can list a ticker twice (share classes); keep the first,
      // which SEC orders by market cap.
      if (!map.has(ticker)) {
        map.set(ticker, { cik: padCik(entry.cik_str), ticker, title: entry.title });
      }
    }
    tableByTicker = map;
  }
  return tableByTicker;
}

/**
 * Resolve a ticker to its SEC CIK. EDGAR spells share classes with dashes
 * (BRK-B), so dots are normalized before lookup (BRK.B -> BRK-B). Throws a
 * clear error for tickers with no SEC filer (ETFs, foreign listings).
 */
export async function resolveCik(rawTicker: string): Promise<CikRecord> {
  const table = await loadTable();
  const ticker = rawTicker.trim().toUpperCase().replace(/\./g, "-");
  const record = table.get(ticker);
  if (!record) {
    throw new Error(
      `Ticker "${rawTicker}" not found in SEC company_tickers.json — ` +
        `it may not be a US SEC filer (e.g. an ETF or foreign listing).`,
    );
  }
  return record;
}
