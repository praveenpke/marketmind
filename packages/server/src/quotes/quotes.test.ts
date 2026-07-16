/**
 * Quote message shaping — synthetic inputs only (no sockets, no network).
 */
import { describe, expect, it } from "vitest";
import { parseFinnhubMessage } from "./finnhub.js";
import { parseStooqQuotePage } from "./stooq-poll.js";

describe("parseFinnhubMessage", () => {
  it("shapes a trade message into relay quotes", () => {
    const raw = JSON.stringify({
      type: "trade",
      data: [
        { s: "AAPL", p: 327.51, t: 1752650000000, v: 25 },
        { s: "MSFT", p: 512.03, t: 1752650000123, v: 10 },
      ],
    });
    expect(parseFinnhubMessage(raw)).toEqual([
      { ticker: "AAPL", price: 327.51, timestamp: 1752650000000, source: "finnhub" },
      { ticker: "MSFT", price: 512.03, timestamp: 1752650000123, source: "finnhub" },
    ]);
  });

  it("ignores pings, malformed JSON, and incomplete trades", () => {
    expect(parseFinnhubMessage('{"type":"ping"}')).toEqual([]);
    expect(parseFinnhubMessage("not json")).toEqual([]);
    expect(
      parseFinnhubMessage(JSON.stringify({ type: "trade", data: [{ s: "AAPL" }, { p: 1 }] })),
    ).toEqual([]);
  });
});

describe("parseStooqQuotePage", () => {
  // Mirrors the real markup: unquoted ids, price as element text
  // (captured from https://stooq.com/q/?s=aapl.us on 2026-07-16).
  const page = `<span id=aq_aapl.us_c4>327.5000</span>
<span id=aq_aapl.us_m2>+12.6400</span>
<span id=aq_aapl.us_ct>328.4500</span>
<span id=aq_msft.us_c4>512.0000</span>`;

  it("prefers the current/extended trade (ct) over the session close (c4)", () => {
    expect(parseStooqQuotePage(page, "aapl.us")).toBe(328.45);
  });

  it("falls back to the session close when ct is absent", () => {
    expect(parseStooqQuotePage(page, "msft.us")).toBe(512);
  });

  it("returns null for unknown symbols, empty fields, and non-quote pages", () => {
    expect(parseStooqQuotePage(page, "nvda.us")).toBeNull();
    expect(parseStooqQuotePage("<span id=aq_aapl.us_ct></span>", "aapl.us")).toBeNull();
    expect(parseStooqQuotePage("<html>The page you requested does not exist</html>", "aapl.us")).toBeNull();
  });

  it("escapes regex metacharacters in symbols (brk-b.us)", () => {
    expect(parseStooqQuotePage("<span id=aq_brk-b.us_c4>492.10</span>", "brk-b.us")).toBe(492.1);
  });
});
