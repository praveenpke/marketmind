/**
 * Milestone-5 live verification: drive the dashboard with Playwright.
 *
 * Loads http://localhost:5173 (both dev servers must be running), waits for
 * real quote ticks over the WebSocket and the Recharts price chart, searches
 * "apple", selects AAPL (which kicks off a research run over SSE), and
 * screenshots the result into docs/screenshots/.
 *
 * Playwright is not a project dependency — run `npm i --no-save playwright`
 * first (plus `npx playwright install chromium` if no browser is cached).
 */
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";

const BASE = "http://localhost:5173";
const OUT = "docs/screenshots";

await mkdir(OUT, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
page.on("console", (msg) => {
  if (msg.type() === "error") console.log(`[browser console.error] ${msg.text()}`);
});
page.on("pageerror", (err) => console.log(`[browser pageerror] ${err.message}`));

await page.goto(BASE, { waitUntil: "networkidle" });

// 1. Quote strip: wait for at least 3 tiles to show real prices (Stooq polls
//    tickers 250ms apart, so the first cycle takes a couple of seconds).
await page.waitForFunction(
  () => document.querySelectorAll(".quote-price").length >= 3,
  { timeout: 60_000 },
);
const quotes = await page.$$eval(".quote-tile", (tiles) =>
  tiles.map((t) => ({
    ticker: t.querySelector(".qt")?.childNodes[0]?.textContent?.trim(),
    price: t.querySelector(".quote-price")?.childNodes[0]?.textContent?.trim(),
    source: t.querySelector(".src")?.textContent?.trim(),
  })),
);
console.log("quote tiles:", JSON.stringify(quotes));

// 2. Chart: the Recharts area path must be drawn from real /api/prices data.
await page.waitForSelector(".chart-box svg path", { timeout: 30_000 });
const chartMeta = await page.textContent(".chart-meta");
console.log("chart meta:", chartMeta?.trim());
const connStatus = await page.getAttribute(".conn", "data-status");
console.log("ws status:", connStatus);

await page.screenshot({ path: `${OUT}/dashboard.png`, fullPage: true });
console.log(`saved ${OUT}/dashboard.png`);

// 3. Search "apple" → dropdown shows AAPL.
await page.fill(".search input", "apple");
await page.waitForSelector(".search-result", { timeout: 15_000 });
const firstResult = await page.textContent(".search-result");
console.log("first search result:", firstResult?.trim());
await page.screenshot({ path: `${OUT}/search.png` });
console.log(`saved ${OUT}/search.png`);

// 4. Select it — this kicks off the SSE research run. Without an
//    ANTHROPIC_API_KEY the pipeline streams router/technicals progress and
//    terminates with the missing-key error → setup callout.
await page.click(".search-result");
await page.waitForSelector(
  ".pipe-node[data-status='done'], .pipe-node[data-status='running']",
  { timeout: 60_000 },
);
// Wait for a terminal state: brief (key present) or callout/error (no key).
await page.waitForSelector(".brief, .callout, .error-box", { timeout: 180_000 });
const nodes = await page.$$eval(".pipe-node", (els) =>
  els.map((el) => ({
    name: el.querySelector(".pipe-name")?.textContent?.trim(),
    status: el.getAttribute("data-status"),
    evidence: el.querySelector(".pipe-evidence")?.textContent?.trim() ?? null,
  })),
);
console.log("pipeline nodes:", JSON.stringify(nodes, null, 2));
const terminal = (await page.$(".brief"))
  ? "brief"
  : (await page.$(".callout"))
    ? "setup callout (missing ANTHROPIC_API_KEY)"
    : "error box";
console.log("terminal state:", terminal);
if (terminal !== "brief") {
  const calloutTitle = await page.textContent(".callout h3, .error-box .tag").catch(() => null);
  console.log("terminal panel title:", calloutTitle?.trim());
}

// Give the last quote flash a beat, then capture the research view.
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/research-aapl.png`, fullPage: true });
console.log(`saved ${OUT}/research-aapl.png`);

await browser.close();
console.log("verification complete");
