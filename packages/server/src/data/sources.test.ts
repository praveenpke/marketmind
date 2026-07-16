import { describe, expect, it } from "vitest";
import {
  extractChallenge,
  parseStooqCsv,
  parseYahooChart,
  solvePow,
  toStooqSymbol,
  toYahooSymbol,
} from "./sources.js";

describe("symbol mapping", () => {
  it("maps plain tickers to stooq symbols", () => {
    expect(toStooqSymbol("AAPL")).toBe("aapl.us");
  });

  it("maps dotted tickers (BRK.B) to dashed stooq symbols", () => {
    expect(toStooqSymbol("BRK.B")).toBe("brk-b.us");
    expect(toStooqSymbol("BF.B")).toBe("bf-b.us");
  });

  it("maps dotted tickers to dashed yahoo symbols", () => {
    expect(toYahooSymbol("BRK.B")).toBe("BRK-B");
    expect(toYahooSymbol("AAPL")).toBe("AAPL");
  });
});

describe("parseStooqCsv", () => {
  it("parses a valid daily CSV", () => {
    const csv = [
      "Date,Open,High,Low,Close,Volume",
      "2024-01-02,187.15,188.44,183.89,185.64,82488700",
      "2024-01-03,184.22,185.88,183.43,184.25,58414500",
    ].join("\n");
    const result = parseStooqCsv(csv);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.bars).toHaveLength(2);
    expect(result.bars[0]).toEqual({
      date: "2024-01-02",
      open: 187.15,
      high: 188.44,
      low: 183.89,
      close: 185.64,
      volume: 82488700,
    });
  });

  it("defaults missing volume to 0", () => {
    const csv = ["Date,Open,High,Low,Close,Volume", "2024-01-02,10,11,9,10.5,"].join("\n");
    const result = parseStooqCsv(csv);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.bars[0]?.volume).toBe(0);
  });

  it("classifies empty and no-data responses", () => {
    expect(parseStooqCsv("").kind).toBe("empty");
    expect(parseStooqCsv("No data").kind).toBe("empty");
    expect(parseStooqCsv("Date,Open,High,Low,Close,Volume\n").kind).toBe("empty");
  });

  it("classifies exceeded-limit and access-denied as source denial", () => {
    const limit = parseStooqCsv("Exceeded the daily hits limit");
    expect(limit.kind).toBe("denied");
    const denied = parseStooqCsv("Access denied");
    expect(denied.kind).toBe("denied");
  });

  it("classifies the JS proof-of-work page as a challenge", () => {
    const html = '<!DOCTYPE html><html><body><script>const c="abc",d=4</script></body></html>';
    expect(parseStooqCsv(html).kind).toBe("challenge");
  });
});

describe("stooq proof-of-work", () => {
  it("extracts challenge and difficulty from the interstitial page", () => {
    const html = '<script>(async()=>{const c="AAAAtest123",d=4,t="0".repeat(d)})()</script>';
    expect(extractChallenge(html)).toEqual({ challenge: "AAAAtest123", difficulty: 4 });
  });

  it("solves a low-difficulty PoW", () => {
    const nonce = solvePow("test-challenge", 1);
    expect(nonce).toBeGreaterThanOrEqual(0);
    // verify the property the server checks
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    const hex = createHash("sha256").update(`test-challenge${nonce}`).digest("hex");
    expect(hex.startsWith("0")).toBe(true);
  });
});

describe("parseYahooChart", () => {
  it("converts timestamps + quote arrays to daily bars, skipping null bars", () => {
    const bars = parseYahooChart({
      chart: {
        result: [
          {
            timestamp: [1704153600, 1704240000, 1704326400],
            indicators: {
              quote: [
                {
                  open: [187.15, null, 184.22],
                  high: [188.44, null, 185.88],
                  low: [183.89, null, 183.43],
                  close: [185.64, null, 184.25],
                  volume: [82488700, null, null],
                },
              ],
            },
          },
        ],
      },
    });
    expect(bars).toHaveLength(2);
    expect(bars[0]?.date).toBe("2024-01-02");
    expect(bars[1]?.volume).toBe(0); // null volume -> 0
  });

  it("returns [] for an empty payload", () => {
    expect(parseYahooChart({})).toEqual([]);
    expect(parseYahooChart({ chart: { result: [] } })).toEqual([]);
  });
});
