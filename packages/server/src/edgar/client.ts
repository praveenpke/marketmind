/**
 * Shared SEC EDGAR HTTP client.
 *
 * SEC fair-access policy requires a descriptive User-Agent with a contact
 * address, and caps automated traffic at 10 requests/second. All EDGAR
 * fetches go through this module: it sets the header and serializes callers
 * into ~150ms slots so even concurrent agents stay under the cap.
 */
export const EDGAR_USER_AGENT = "MarketMind/0.1 (praveenkumar199324@gmail.com)";

const MIN_INTERVAL_MS = 150;

/** Timestamp of the next free request slot (global across the process). */
let nextSlotAt = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function throttle(): Promise<void> {
  const now = Date.now();
  const slot = Math.max(now, nextSlotAt);
  nextSlotAt = slot + MIN_INTERVAL_MS;
  if (slot > now) await sleep(slot - now);
}

async function edgarFetch(url: string): Promise<Response> {
  await throttle();
  const res = await fetch(url, {
    headers: {
      "User-Agent": EDGAR_USER_AGENT,
      "Accept-Encoding": "gzip, deflate",
    },
  });
  if (!res.ok) {
    throw new Error(`EDGAR request failed: HTTP ${res.status} for ${url}`);
  }
  return res;
}

export async function edgarJson<T>(url: string): Promise<T> {
  const res = await edgarFetch(url);
  return (await res.json()) as T;
}

export async function edgarText(url: string): Promise<string> {
  const res = await edgarFetch(url);
  return res.text();
}
