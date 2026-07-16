// One-off: drive the paper ticket in the real UI and screenshot the portfolio
// panel for docs/. Run with the dev servers up: node scripts/shot-portfolio.mjs
import { chromium } from "playwright";

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
await page.goto("http://localhost:5173/", { waitUntil: "networkidle" });

// Wait for live quotes and the first portfolio snapshot over the ws. The
// keyless Stooq poller ticks every 15s, so give every tile a full cycle.
await page.waitForSelector(".acct-equity", { timeout: 30_000 });
await page.waitForFunction(
  () => document.querySelectorAll(".quote-tile .quote-price").length >= 5,
  undefined,
  { timeout: 40_000 },
);

// Place a real buy through the chart ticket (fills at the live Stooq quote).
const ticket = page.locator(".desk .ticket").first();
await ticket.locator(".ticket-qty").fill("5");
await ticket.locator('.ticket-btn[data-side="buy"]').click();
await page.waitForSelector('.ticket-note[data-kind="fill"]', { timeout: 30_000 });

// Let the snapshot land, then capture the full desk with the portfolio panel.
await page.waitForSelector(".positions .pos-row", { timeout: 15_000 });
await page.locator(".portfolio").scrollIntoViewIfNeeded();
await page.waitForTimeout(400);
await page.screenshot({ path: "docs/screenshots/portfolio.png", fullPage: true });

console.log("fill note:", await page.locator(".ticket-note").first().textContent());
console.log("equity   :", await page.locator(".acct-equity").textContent());
console.log("positions:", await page.locator(".positions .pos-row").count());
await browser.close();
