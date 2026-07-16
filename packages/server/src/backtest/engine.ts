/**
 * Backtest engine — PURE. No DuckDB, no network: takes recommendation rows and
 * daily close series, returns an equity curve + metrics. Fully unit-testable
 * with synthetic recommendations against any price data.
 *
 * Verdict → position rule (LONG/FLAT, documented choice):
 *   - bullish            → the ticker's sleeve is fully long
 *   - neutral OR bearish → the ticker's sleeve is in cash (0% return)
 *   We deliberately do NOT short on bearish verdicts: the paper account is
 *   long-only, shorting adds borrow-cost/margin modeling we can't source
 *   keyless, and long/flat keeps the comparison against buy-and-hold honest.
 *
 * Point-in-time discipline (no lookahead):
 *   A recommendation dated D is built from data through D's close, so the
 *   earliest actionable fill is the NEXT trading session. We fill at the close
 *   of the first calendar day AFTER D, and the position starts earning returns
 *   the day after that fill. Exits fill the same way.
 *
 * Portfolio model: one equal-weight sleeve per ticker in the recommendation
 *   set (weight 1/N, fixed). A flat sleeve sits in cash at 0%. Daily strategy
 *   return = Σ weight × position(yesterday's close) × ticker daily return.
 *
 * Metrics: total return, max drawdown (peak-to-trough on the equity curve),
 *   Sharpe (rf = 0, mean/std of daily returns × √252), win rate over long
 *   episodes (entry fill close → exit fill close; an episode still open at the
 *   end is marked at the final close and counted).
 */
import type { BacktestMetrics, EquityPoint, Recommendation } from "@marketmind/shared";

export interface DailyClose {
  date: string; // YYYY-MM-DD
  close: number;
}

export interface EngineInput {
  recommendations: Recommendation[];
  /** Daily closes per ticker, ascending by date. */
  series: ReadonlyMap<string, DailyClose[]>;
  /** Buy-and-hold baseline series (SPY), ascending by date — defines the calendar. */
  baseline: DailyClose[];
}

export interface EngineOutput {
  from: string;
  to: string;
  tradingDays: number;
  curve: EquityPoint[];
  strategy: BacktestMetrics;
  baseline: BacktestMetrics;
}

export const START_EQUITY = 100;

/** Human-readable statement of the position rule (surfaced in API responses). */
export const POSITION_RULE =
  "bullish → long the ticker's equal-weight sleeve; neutral/bearish → sleeve in cash " +
  "(long/flat, no shorting). Recommendations dated D fill at the close of the first " +
  "trading day after D — no lookahead.";

interface TickerTimeline {
  /** Close aligned to each calendar index (carried forward; null before first bar). */
  closes: (number | null)[];
  /** Position held at each calendar day's close (0 or 1). */
  posAtClose: number[];
}

function isLong(verdict: Recommendation["verdict"]): boolean {
  return verdict === "bullish";
}

/** Align a ticker's closes to the calendar, carrying the last close forward. */
function alignCloses(calendar: string[], series: DailyClose[]): (number | null)[] {
  const byDate = new Map(series.map((b) => [b.date, b.close]));
  const out: (number | null)[] = [];
  let last: number | null = null;
  for (const date of calendar) {
    const close = byDate.get(date);
    if (close !== undefined) last = close;
    out.push(last);
  }
  return out;
}

/**
 * Position at each calendar day's close: the latest recommendation whose fill
 * day (first calendar day strictly after asOf) is on or before that day.
 * A fill is only effective once the ticker has a known close.
 */
function buildPositions(
  calendar: string[],
  closes: (number | null)[],
  recs: Recommendation[],
): number[] {
  const sorted = [...recs].sort((a, b) => a.asOf.localeCompare(b.asOf));
  const pos = new Array<number>(calendar.length).fill(0);
  let next = 0;
  let current = 0;
  for (let i = 0; i < calendar.length; i++) {
    const date = calendar[i]!;
    // Apply every recommendation whose fill day has arrived (asOf < today).
    while (next < sorted.length && sorted[next]!.asOf < date) {
      current = isLong(sorted[next]!.verdict) ? 1 : 0;
      next++;
    }
    // Can't hold a position in a ticker that has no price yet.
    pos[i] = closes[i] === null ? 0 : current;
  }
  return pos;
}

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function stddev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Annualized Sharpe over daily returns, rf = 0; null when undefined. */
export function sharpeRatio(dailyReturns: number[]): number | null {
  const sd = stddev(dailyReturns);
  if (dailyReturns.length < 2 || sd === 0) return null;
  return (mean(dailyReturns) / sd) * Math.sqrt(252);
}

/** Worst peak-to-trough decline of an equity series (≤ 0). */
export function maxDrawdown(equity: number[]): number {
  let peak = -Infinity;
  let worst = 0;
  for (const e of equity) {
    peak = Math.max(peak, e);
    worst = Math.min(worst, e / peak - 1);
  }
  return worst;
}

/** Long episodes (consecutive pos=1 runs) → per-episode returns entry→exit close. */
function episodeReturns(closes: (number | null)[], pos: number[]): number[] {
  const out: number[] = [];
  let entry: number | null = null;
  for (let i = 0; i < pos.length; i++) {
    const close = closes[i];
    if (pos[i] === 1 && entry === null && close != null) {
      entry = close; // fill at this day's close
    } else if (pos[i] === 0 && entry !== null && close != null) {
      out.push(close / entry - 1); // exit fill at this day's close
      entry = null;
    }
  }
  const last = closes[closes.length - 1];
  if (entry !== null && last != null && last !== entry) out.push(last / entry - 1);
  else if (entry !== null && last != null) out.push(0);
  return out;
}

function metricsFrom(
  equity: number[],
  dailyReturns: number[],
  episodes: number[],
): BacktestMetrics {
  const first = equity[0] ?? START_EQUITY;
  const last = equity[equity.length - 1] ?? START_EQUITY;
  const wins = episodes.filter((r) => r > 0).length;
  return {
    totalReturn: last / first - 1,
    maxDrawdown: maxDrawdown(equity),
    sharpe: sharpeRatio(dailyReturns),
    winRate: episodes.length > 0 ? wins / episodes.length : null,
    trades: episodes.length,
  };
}

/**
 * Replay recommendations against the price history. The calendar is the
 * baseline's trading days from the first recommendation date to the end of
 * the baseline series.
 */
export function runBacktest(input: EngineInput): EngineOutput {
  const { recommendations, series, baseline } = input;
  if (recommendations.length === 0) {
    throw new Error("No recommendations to replay — nothing to backtest.");
  }
  if (baseline.length < 2) {
    throw new Error("Baseline series is too short to form a calendar.");
  }

  const firstRecDate = recommendations.reduce(
    (min, r) => (r.asOf < min ? r.asOf : min),
    recommendations[0]!.asOf,
  );
  const calendar = baseline.filter((b) => b.date >= firstRecDate).map((b) => b.date);
  if (calendar.length < 2) {
    throw new Error(
      `Baseline has no trading days after the first recommendation (${firstRecDate}).`,
    );
  }

  const tickers = [...new Set(recommendations.map((r) => r.ticker))].sort();
  const weight = 1 / tickers.length;

  const timelines = new Map<string, TickerTimeline>();
  for (const ticker of tickers) {
    const closes = alignCloses(calendar, series.get(ticker) ?? []);
    const recs = recommendations.filter((r) => r.ticker === ticker);
    timelines.set(ticker, { closes, posAtClose: buildPositions(calendar, closes, recs) });
  }

  // Daily strategy returns: position held at yesterday's close earns today's move.
  const strategyReturns: number[] = [];
  const strategyEquity: number[] = [START_EQUITY];
  for (let i = 1; i < calendar.length; i++) {
    let r = 0;
    for (const { closes, posAtClose } of timelines.values()) {
      const prev = closes[i - 1];
      const cur = closes[i];
      if (posAtClose[i - 1] === 1 && prev != null && cur != null && prev !== 0) {
        r += weight * (cur / prev - 1);
      }
    }
    strategyReturns.push(r);
    strategyEquity.push(strategyEquity[i - 1]! * (1 + r));
  }

  // Buy-and-hold baseline over the same calendar, normalized to START_EQUITY.
  const baselineCloses = alignCloses(calendar, baseline) as number[]; // calendar ⊆ baseline dates
  const baseStart = baselineCloses[0]!;
  const baselineEquity = baselineCloses.map((c) => (START_EQUITY * c) / baseStart);
  const baselineReturns: number[] = [];
  for (let i = 1; i < baselineCloses.length; i++) {
    baselineReturns.push(baselineCloses[i]! / baselineCloses[i - 1]! - 1);
  }

  const episodes = tickers.flatMap((t) => {
    const tl = timelines.get(t)!;
    return episodeReturns(tl.closes, tl.posAtClose);
  });

  const curve: EquityPoint[] = calendar.map((date, i) => ({
    date,
    strategy: strategyEquity[i]!,
    baseline: baselineEquity[i]!,
  }));

  return {
    from: calendar[0]!,
    to: calendar[calendar.length - 1]!,
    tradingDays: calendar.length,
    curve,
    strategy: metricsFrom(strategyEquity, strategyReturns, episodes),
    baseline: metricsFrom(baselineEquity, baselineReturns, [
      baselineEquity[baselineEquity.length - 1]! / START_EQUITY - 1,
    ]),
  };
}

/** Stride-downsample an equity curve for the wire (always keeps first + last). */
export function downsampleCurve(curve: EquityPoint[], maxPoints = 1200): EquityPoint[] {
  if (curve.length <= maxPoints) return curve;
  const stride = Math.ceil(curve.length / maxPoints);
  const out = curve.filter((_, i) => i % stride === 0);
  const last = curve[curve.length - 1]!;
  if (out[out.length - 1]!.date !== last.date) out.push(last);
  return out;
}
