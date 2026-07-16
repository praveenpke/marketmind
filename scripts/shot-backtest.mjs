/**
 * Milestone-7 live verification: screenshot the backtesting view.
 *
 * Loads http://localhost:5173 (both dev servers must be running), scrolls to
 * the Backtest panel, waits for the equity curve (strategy vs buy-and-hold SPY)
 * and the metrics cards to render from real replayed signals, and screenshots
 * the panel into docs/screenshots/backtest.png.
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
const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
page.on("pageerror", (err) => console.log(`[browser pageerror] ${err.message}`));

await page.goto(BASE, { waitUntil: "networkidle" });

const panel = page.locator(".bt-panel");
await panel.scrollIntoViewIfNeeded();

// The sma-cross backtest replays real signals server-side, so give the query a
// generous window, then assert the curve + metric cards actually rendered.
await panel.locator(".recharts-line").first().waitFor({ timeout: 30_000 });
await page.locator(".bt-metric-v").first().waitFor({ timeout: 30_000 });

const totalReturn = (await page.locator(".bt-metric-v").first().textContent())?.trim();
const window = (await page.locator(".bt-window").textContent())?.trim();
console.log(`[backtest] window: ${window}`);
console.log(`[backtest] strategy total return card: ${totalReturn}`);

await page.waitForTimeout(600); // let the line animation settle
await panel.screenshot({ path: `${OUT}/backtest.png` });
console.log(`[backtest] screenshot → ${OUT}/backtest.png`);

await browser.close();
