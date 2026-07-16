/**
 * Position math unit tests — synthetic fills only (avg cost re-weighting,
 * realized P&L on partial sells, full closes, oversell guards) plus the
 * snapshot computation used for live P&L pushes.
 */
import { describe, expect, it } from "vitest";
import type { Quote } from "@marketmind/shared";
import { applyFill, computeSnapshot, OversellError, type PositionLot } from "./math.js";

const quote = (ticker: string, price: number, timestamp = 1_700_000_000_000): Quote => ({
  ticker,
  price,
  timestamp,
  source: "stooq",
});

describe("applyFill — buys", () => {
  it("opens a lot at the fill price", () => {
    const { position, realizedPnl } = applyFill(null, "AAPL", "buy", 10, 200);
    expect(position).toEqual({ ticker: "AAPL", quantity: 10, avgCost: 200 });
    expect(realizedPnl).toBe(0);
  });

  it("re-weights average cost across successive buys", () => {
    const first = applyFill(null, "AAPL", "buy", 10, 100).position;
    const { position } = applyFill(first, "AAPL", "buy", 30, 140);
    // (10×100 + 30×140) / 40 = 130
    expect(position).toEqual({ ticker: "AAPL", quantity: 40, avgCost: 130 });
  });

  it("rejects non-positive quantity and price", () => {
    expect(() => applyFill(null, "AAPL", "buy", 0, 100)).toThrow(/quantity/i);
    expect(() => applyFill(null, "AAPL", "buy", 1, -5)).toThrow(/price/i);
  });
});

describe("applyFill — sells", () => {
  const lot: PositionLot = { ticker: "MSFT", quantity: 40, avgCost: 130 };

  it("realizes P&L on a partial sell and keeps avgCost on the remainder", () => {
    const { position, realizedPnl } = applyFill(lot, "MSFT", "sell", 15, 150);
    expect(realizedPnl).toBe(15 * (150 - 130)); // +300
    expect(position).toEqual({ ticker: "MSFT", quantity: 25, avgCost: 130 });
  });

  it("realizes a loss when selling below avg cost", () => {
    const { realizedPnl } = applyFill(lot, "MSFT", "sell", 10, 120);
    expect(realizedPnl).toBe(10 * (120 - 130)); // −100
  });

  it("closes the lot when the full quantity is sold", () => {
    const { position, realizedPnl } = applyFill(lot, "MSFT", "sell", 40, 131);
    expect(position).toBeNull();
    expect(realizedPnl).toBeCloseTo(40, 8);
  });

  it("throws OversellError beyond held quantity and with no position", () => {
    expect(() => applyFill(lot, "MSFT", "sell", 41, 150)).toThrow(OversellError);
    expect(() => applyFill(null, "MSFT", "sell", 1, 150)).toThrow(/no open position/);
  });
});

describe("computeSnapshot", () => {
  const account = { cash: 60_000, startingCash: 100_000, realizedPnl: 500, tradeCount: 7 };
  const lots: PositionLot[] = [
    { ticker: "MSFT", quantity: 20, avgCost: 400 },
    { ticker: "AAPL", quantity: 100, avgCost: 190 },
  ];

  it("marks positions to the latest quotes and totals equity + P&L", () => {
    const quotes = new Map([
      ["AAPL", quote("AAPL", 200)],
      ["MSFT", quote("MSFT", 390)],
    ]);
    const snap = computeSnapshot(account, lots, quotes, 1_700_000_123_456);

    expect(snap.positions.map((p) => p.ticker)).toEqual(["AAPL", "MSFT"]); // sorted
    const aapl = snap.positions[0];
    expect(aapl).toMatchObject({
      quantity: 100,
      avgCost: 190,
      costBasis: 19_000,
      lastPrice: 200,
      marketValue: 20_000,
      unrealizedPnl: 1_000,
    });
    expect(snap.marketValue).toBe(20_000 + 7_800);
    expect(snap.equity).toBe(60_000 + 27_800);
    expect(snap.unrealizedPnl).toBe(1_000 - 200);
    expect(snap.totalPnl).toBe(snap.equity - 100_000);
    expect(snap.asOf).toBe(1_700_000_123_456);
    expect(snap.tradeCount).toBe(7);
  });

  it("values un-quoted lots at cost basis with zero unrealized P&L", () => {
    const snap = computeSnapshot(account, lots, new Map());
    expect(snap.positions.every((p) => p.lastPrice === null && p.unrealizedPnl === 0)).toBe(true);
    expect(snap.marketValue).toBe(19_000 + 8_000);
  });

  it("handles an all-cash account", () => {
    const snap = computeSnapshot({ cash: 100_000, startingCash: 100_000, realizedPnl: 0, tradeCount: 0 }, [], new Map());
    expect(snap.equity).toBe(100_000);
    expect(snap.totalPnl).toBe(0);
    expect(snap.positions).toEqual([]);
  });
});
