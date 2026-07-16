/**
 * Unit tests for the technicals agent SQL math, run against an in-memory
 * DuckDB seeded with small synthetic fixtures (synthetic data is allowed in
 * tests only — runtime code touches real loaded history exclusively).
 */
import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { beforeAll, describe, expect, it } from "vitest";
import { computeTechnicals } from "./technicals.js";

let conn: DuckDBConnection;

const DAY_MS = 86_400_000;
const BASE = Date.UTC(2020, 0, 6); // 2020-01-06

/** Calendar date `i` days after the fixture base date, as YYYY-MM-DD. */
function day(i: number): string {
  return new Date(BASE + i * DAY_MS).toISOString().slice(0, 10);
}

interface Bar {
  date: string;
  close: number;
  high?: number;
  low?: number;
}

async function insertBars(ticker: string, bars: Bar[]): Promise<void> {
  const values = bars
    .map((b) => {
      const high = b.high ?? b.close;
      const low = b.low ?? b.close;
      return `('${ticker}', DATE '${b.date}', ${b.close}, ${high}, ${low}, ${b.close}, 1000)`;
    })
    .join(",\n");
  await conn.run(`INSERT INTO prices VALUES ${values}`);
}

/** Sample standard deviation, mirroring DuckDB's stddev_samp. */
function stddevSamp(xs: number[]): number {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const ss = xs.reduce((a, x) => a + (x - mean) ** 2, 0);
  return Math.sqrt(ss / (xs.length - 1));
}

beforeAll(async () => {
  const instance = await DuckDBInstance.create(":memory:");
  conn = await instance.connect();
  await conn.run(`
    CREATE TABLE prices (
      ticker VARCHAR NOT NULL,
      date   DATE    NOT NULL,
      open   DOUBLE  NOT NULL,
      high   DOUBLE  NOT NULL,
      low    DOUBLE  NOT NULL,
      close  DOUBLE  NOT NULL,
      volume BIGINT  NOT NULL
    );
  `);

  // RET: 2200 consecutive days, close 100 everywhere except 110 on the last
  // day — every trailing return is exactly +10%.
  await insertBars(
    "RET",
    Array.from({ length: 2200 }, (_, i) => ({ date: day(i), close: i === 2199 ? 110 : 100 })),
  );

  // NEW: only 40 days of history — 1m return exists, 6m/1y/5y do not, and
  // there are not enough bars for SMA-50/200.
  await insertBars(
    "NEW",
    Array.from({ length: 40 }, (_, i) => ({ date: day(i), close: i === 39 ? 120 : 100 })),
  );

  // DD: 100 -> 120 (peak) -> 60 (trough) -> 90: max drawdown is exactly -50%.
  await insertBars("DD", [
    { date: day(0), close: 100 },
    { date: day(1), close: 120 },
    { date: day(2), close: 60 },
    { date: day(3), close: 90 },
  ]);

  // W52: an old bar far outside the 52-week window with an extreme high/low
  // that must be excluded, then 10 recent bars spanning high 200 / low 100
  // with the latest close at 150 (mid-range).
  await insertBars("W52", [
    { date: day(0), close: 300, high: 500, low: 10 }, // latest is day(400): excluded
    ...Array.from({ length: 10 }, (_, i) => ({
      date: day(391 + i),
      close: 150,
      high: i === 3 ? 200 : 160,
      low: i === 5 ? 100 : 140,
    })),
  ]);

  // SMA: 200 days at 100 then 10 days at 50. Final SMA-50 = 90, SMA-200 =
  // 97.5 (death cross); the sign of (sma50 - sma200) first flips on day 200.
  await insertBars(
    "SMA",
    Array.from({ length: 210 }, (_, i) => ({ date: day(i), close: i < 200 ? 100 : 50 })),
  );

  // VOL: 300 days with alternating-sign log returns of growing magnitude, so
  // rolling 30d volatility is strictly increasing and today's value is the
  // all-time max (percentile = 1).
  const volBars: Bar[] = [{ date: day(0), close: 100 }];
  const rets: number[] = [];
  for (let i = 1; i < 300; i++) {
    const r = (i % 2 === 0 ? 1 : -1) * 0.0005 * i;
    rets.push(r);
    const prev = volBars[i - 1];
    if (!prev) throw new Error("fixture bug");
    volBars.push({ date: day(i), close: prev.close * Math.exp(r) });
  }
  await insertBars("VOL", volBars);
  expectedVol = stddevSamp(rets.slice(-30)) * Math.sqrt(252);
});

let expectedVol = 0;

describe("computeTechnicals", () => {
  it("computes trailing returns over 1m/6m/1y/5y", async () => {
    const report = await computeTechnicals(conn, "RET");
    expect(report.asOf).toBe(day(2199));
    for (const window of ["1m", "6m", "1y", "5y"] as const) {
      const stat = report.returns[window];
      expect(stat.value).toBeCloseTo(0.1, 12);
      expect(stat.citation.type).toBe("price-series");
      expect(stat.citation.sql).toContain("FROM prices");
      expect(stat.citation.dateRange.end).toBe(day(2199));
    }
    // 1y window starts exactly one year before the latest bar (2026-01-13).
    expect(report.returns["1y"].citation.dateRange.start).toBe("2025-01-13");
  });

  it("returns null for windows longer than the available history", async () => {
    const report = await computeTechnicals(conn, "NEW");
    expect(report.returns["1m"].value).toBeCloseTo(0.2, 12);
    expect(report.returns["6m"].value).toBeNull();
    expect(report.returns["1y"].value).toBeNull();
    expect(report.returns["5y"].value).toBeNull();
    // Null stats still carry a citation covering the history that was searched.
    expect(report.returns["5y"].citation.dateRange).toEqual({ start: day(0), end: day(39) });
    // 40 bars is also not enough for SMA-50/200.
    expect(report.sma.value.sma50).toBeNull();
    expect(report.sma.value.sma200).toBeNull();
    expect(report.sma.value.crossover).toBe("insufficient-data");
    expect(report.sma.value.lastCrossoverDate).toBeNull();
  });

  it("finds the max drawdown with peak and trough dates", async () => {
    const report = await computeTechnicals(conn, "DD");
    expect(report.maxDrawdown.value).toEqual({
      drawdown: expect.closeTo(-0.5, 12) as number,
      peakDate: day(1),
      peakClose: 120,
      troughDate: day(2),
      troughClose: 60,
    });
    expect(report.maxDrawdown.citation.dateRange).toEqual({ start: day(0), end: day(3) });
    // 4 bars: no 30-day volatility window exists yet.
    expect(report.volatility.value.realized30dAnnualized).toBeNull();
    expect(report.volatility.value.percentileVsOwnHistory).toBeNull();
  });

  it("computes the 52-week range excluding older bars", async () => {
    const report = await computeTechnicals(conn, "W52");
    expect(report.week52.value).toEqual({
      high: 200,
      low: 100,
      currentClose: 150,
      positionInRange: 0.5,
    });
    expect(report.week52.citation.dateRange).toEqual({ start: day(391), end: day(400) });
  });

  it("computes SMA 50/200, crossover state, and last crossover date", async () => {
    const report = await computeTechnicals(conn, "SMA");
    expect(report.sma.value.sma50).toBeCloseTo(90, 12); // (40*100 + 10*50) / 50
    expect(report.sma.value.sma200).toBeCloseTo(97.5, 12); // (190*100 + 10*50) / 200
    expect(report.sma.value.crossover).toBe("death");
    expect(report.sma.value.lastCrossoverDate).toBe(day(200)); // first bar at 50
  });

  it("computes 30d realized vol (annualized) and its own-history percentile", async () => {
    const report = await computeTechnicals(conn, "VOL");
    expect(report.volatility.value.realized30dAnnualized).toBeCloseTo(expectedVol, 8);
    expect(report.volatility.value.percentileVsOwnHistory).toBe(1);
  });

  it("rejects a ticker with no loaded history, pointing at the loader", async () => {
    await expect(computeTechnicals(conn, "ZZZZ")).rejects.toThrow(
      /No price history for "ZZZZ".*npm run load/s,
    );
  });

  it("rejects malformed tickers before touching SQL", async () => {
    await expect(computeTechnicals(conn, "AAPL'; DROP TABLE prices; --")).rejects.toThrow(
      /Invalid ticker/,
    );
  });
});
