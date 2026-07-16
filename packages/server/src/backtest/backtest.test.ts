/**
 * Backtest tests.
 *
 * The engine is pure, so it is exercised with SYNTHETIC recommendation rows
 * (allowed in tests) against price series where every metric can be computed
 * by hand. The sma-cross generator runs against an in-memory DuckDB fixture,
 * and one guarded test replays it over the REAL loaded price history
 * (data/marketmind.duckdb, read-only) when the file exists.
 */
import fs from "node:fs";
import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import type { Recommendation } from "@marketmind/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_DB_PATH } from "../agents/technicals.js";
import {
  downsampleCurve,
  maxDrawdown,
  runBacktest,
  sharpeRatio,
  type DailyClose,
} from "./engine.js";
import { smaCrossRecommendations } from "./sma-cross.js";

const DAY_MS = 86_400_000;
const BASE = Date.UTC(2024, 0, 1); // 2024-01-01

function day(i: number): string {
  return new Date(BASE + i * DAY_MS).toISOString().slice(0, 10);
}

function series(closes: number[], startDay = 0): DailyClose[] {
  return closes.map((close, i) => ({ date: day(startDay + i), close }));
}

function rec(ticker: string, asOfDay: number, verdict: Recommendation["verdict"]): Recommendation {
  return { ticker, asOf: day(asOfDay), verdict, confidence: 0.5 };
}

describe("runBacktest — verdict → position rule and fill timing", () => {
  it("fills a bullish recommendation at the NEXT day's close (no lookahead)", () => {
    // Ticker compounds +10%/day. Rec dated d0 → fill at close d1 → the first
    // captured return is d1→d2. Day 0→1's +10% must NOT be captured.
    const closes = [100, 110, 121, 133.1, 146.41];
    const out = runBacktest({
      recommendations: [rec("AAA", 0, "bullish")],
      series: new Map([["AAA", series(closes)]]),
      baseline: series([100, 100, 100, 100, 100]),
    });
    // Compounded equity carries IEEE-754 epsilon (100 * 1.1 → 110.0000…01);
    // round to compare the intended hand-computed curve.
    expect(out.curve.map((p) => Number(p.strategy.toFixed(6)))).toEqual([100, 100, 110, 121, 133.1]);
    expect(out.strategy.totalReturn).toBeCloseTo(0.331, 10);
    // One episode: entry 110 (close d1) → marked at 146.41 at the end.
    expect(out.strategy.trades).toBe(1);
    expect(out.strategy.winRate).toBe(1);
  });

  it("keeps neutral and bearish verdicts flat (long/flat, no shorting)", () => {
    for (const verdict of ["neutral", "bearish"] as const) {
      const out = runBacktest({
        recommendations: [rec("AAA", 0, verdict)],
        series: new Map([["AAA", series([100, 90, 80, 70, 60])]]),
        baseline: series([100, 100, 100, 100, 100]),
      });
      expect(out.curve.map((p) => p.strategy)).toEqual([100, 100, 100, 100, 100]);
      expect(out.strategy.trades).toBe(0);
      expect(out.strategy.winRate).toBeNull();
      expect(out.strategy.sharpe).toBeNull(); // zero-variance returns
    }
  });

  it("exits at the close of the day after a bearish recommendation", () => {
    // bullish@d0 → long from close d1; bearish@d2 → flat from close d3.
    // Captured: d1→d2 (+10%) and d2→d3 (+10%); d3→d4 is missed.
    const closes = [100, 110, 121, 133.1, 146.41];
    const out = runBacktest({
      recommendations: [rec("AAA", 0, "bullish"), rec("AAA", 2, "bearish")],
      series: new Map([["AAA", series(closes)]]),
      baseline: series([100, 100, 100, 100, 100]),
    });
    expect(out.curve.map((p) => Number(p.strategy.toFixed(6)))).toEqual([100, 100, 110, 121, 121]);
    // Episode: entry 110 (close d1) → exit 133.1 (close d3) = +21%.
    expect(out.strategy.trades).toBe(1);
    expect(out.strategy.winRate).toBe(1);
  });

  it("equal-weights sleeves and scores win rate per episode", () => {
    // AAA wins (+10%/day), BBB loses (−10%/day); both long from close d1.
    const out = runBacktest({
      recommendations: [rec("AAA", 0, "bullish"), rec("BBB", 0, "bullish")],
      series: new Map([
        ["AAA", series([100, 110, 121])],
        ["BBB", series([100, 90, 81])],
      ]),
      baseline: series([100, 100, 100]),
    });
    // Day 2: ½(+10%) + ½(−10%) = 0.
    expect(out.curve[2]!.strategy).toBeCloseTo(100, 10);
    expect(out.strategy.trades).toBe(2);
    expect(out.strategy.winRate).toBe(0.5);
  });

  it("normalizes the buy-and-hold baseline to the same start equity", () => {
    const out = runBacktest({
      recommendations: [rec("AAA", 0, "neutral")],
      series: new Map([["AAA", series([1, 1, 1, 1])]]),
      baseline: series([400, 440, 420, 500]),
    });
    expect(out.curve.map((p) => p.baseline)).toEqual([100, 110, 105, 125]);
    expect(out.baseline.totalReturn).toBeCloseTo(0.25, 10);
    expect(out.baseline.maxDrawdown).toBeCloseTo(420 / 440 - 1, 10);
    expect(out.baseline.trades).toBe(1); // buy-and-hold = one trade
  });

  it("starts the calendar at the first recommendation date", () => {
    const out = runBacktest({
      recommendations: [rec("AAA", 2, "bullish")],
      series: new Map([["AAA", series([1, 1, 1, 1, 1, 1])]]),
      baseline: series([100, 100, 100, 100, 100, 100]),
    });
    expect(out.from).toBe(day(2));
    expect(out.tradingDays).toBe(4);
  });

  it("throws when there is nothing to replay", () => {
    expect(() =>
      runBacktest({ recommendations: [], series: new Map(), baseline: series([1, 2]) }),
    ).toThrow(/No recommendations/);
  });
});

describe("metric helpers", () => {
  it("maxDrawdown finds the worst peak-to-trough decline", () => {
    expect(maxDrawdown([100, 120, 90, 100, 80])).toBeCloseTo(80 / 120 - 1, 12);
    expect(maxDrawdown([100, 110, 120])).toBe(0);
  });

  it("sharpeRatio annualizes mean/std of daily returns and guards degenerate input", () => {
    // returns [0.01, -0.01, 0.02]: mean 1/150, sample std 0.0152753…
    expect(sharpeRatio([0.01, -0.01, 0.02])).toBeCloseTo(6.928, 3);
    expect(sharpeRatio([0.01])).toBeNull();
    expect(sharpeRatio([0.005, 0.005, 0.005])).toBeNull();
  });

  it("downsampleCurve keeps first and last points", () => {
    const curve = Array.from({ length: 3000 }, (_, i) => ({
      date: day(i),
      strategy: i,
      baseline: i,
    }));
    const out = downsampleCurve(curve, 1200);
    expect(out.length).toBeLessThanOrEqual(1201);
    expect(out[0]!.date).toBe(day(0));
    expect(out[out.length - 1]!.date).toBe(day(2999));
  });
});

describe("smaCrossRecommendations (in-memory DuckDB, synthetic fixture)", () => {
  let conn: DuckDBConnection;

  beforeAll(async () => {
    const instance = await DuckDBInstance.create(":memory:");
    conn = await instance.connect();
    await conn.run(`
      CREATE TABLE prices (
        ticker VARCHAR NOT NULL, date DATE NOT NULL,
        open DOUBLE NOT NULL, high DOUBLE NOT NULL, low DOUBLE NOT NULL,
        close DOUBLE NOT NULL, volume BIGINT NOT NULL
      );
    `);
    // 260 rising days (sma50 > sma200 once both windows fill) then a crash to
    // a low plateau long enough to force a death cross.
    const closes: number[] = [];
    for (let i = 0; i < 260; i++) closes.push(100 + i);
    for (let i = 0; i < 120; i++) closes.push(40);
    const values = closes
      .map((c, i) => `('XTEST', DATE '${day(i)}', ${c}, ${c}, ${c}, ${c}, 1000)`)
      .join(",");
    await conn.run(`INSERT INTO prices VALUES ${values}`);
  });

  it("emits an initial state recommendation plus real crossover flips", async () => {
    const recs = await smaCrossRecommendations(conn, "XTEST", day(210));
    expect(recs.length).toBeGreaterThanOrEqual(2);
    // Initial state: uptrend with both SMAs valid → bullish.
    expect(recs[0]!.verdict).toBe("bullish");
    expect(recs[0]!.asOf).toBe(day(210)); // first valid day ≥ from (daily bars)
    // The crash must produce a death cross → bearish flip, in date order.
    expect(recs[recs.length - 1]!.verdict).toBe("bearish");
    const dates = recs.map((r) => r.asOf);
    expect([...dates].sort()).toEqual(dates);
    for (const r of recs) {
      expect(r.confidence).toBeGreaterThanOrEqual(0.05);
      expect(r.confidence).toBeLessThanOrEqual(0.95);
    }
  });

  it("returns [] when the ticker has fewer than 200 bars", async () => {
    await conn.run(
      `INSERT INTO prices VALUES ('SHORT', DATE '${day(0)}', 1, 1, 1, 1, 10)`,
    );
    expect(await smaCrossRecommendations(conn, "SHORT", day(0))).toEqual([]);
  });
});

// Real price data (spec: synthetic recommendations + REAL history) — only
// runs when the loaded market DB exists; read-only, safe alongside nothing.
describe.skipIf(!fs.existsSync(DEFAULT_DB_PATH))("sma-cross over real loaded history", () => {
  it("replays real AAPL crossover signals through the engine", async () => {
    const instance = await DuckDBInstance.create(DEFAULT_DB_PATH, { access_mode: "READ_ONLY" });
    const conn = await instance.connect();
    const recs = await smaCrossRecommendations(conn, "AAPL", "2016-01-01");
    expect(recs.length).toBeGreaterThan(2);

    const fetch = async (ticker: string): Promise<DailyClose[]> => {
      const reader = await conn.runAndReadAll(
        `SELECT strftime(date, '%Y-%m-%d'), close FROM prices
         WHERE ticker = ? AND date >= DATE '2016-01-01' ORDER BY date`,
        [ticker],
      );
      return reader.getRows().map((r) => ({ date: String(r[0]), close: Number(r[1]) }));
    };
    // MSFT stands in as the baseline series here purely to exercise the
    // engine on real data — the service layer uses SPY (loaded on demand).
    const out = runBacktest({
      recommendations: recs,
      series: new Map([["AAPL", await fetch("AAPL")]]),
      baseline: await fetch("MSFT"),
    });
    expect(out.tradingDays).toBeGreaterThan(1000);
    expect(Number.isFinite(out.strategy.totalReturn)).toBe(true);
    expect(out.strategy.maxDrawdown).toBeLessThanOrEqual(0);
    expect(out.strategy.trades).toBeGreaterThan(0);
    conn.closeSync();
    instance.closeSync();
  });
});
