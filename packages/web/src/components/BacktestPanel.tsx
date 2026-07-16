/**
 * Backtesting panel: replays a strategy's recommendations against subsequent
 * price history via `GET /api/backtest` and charts the strategy equity curve
 * against the buy-and-hold SPY baseline (both normalized to 100), with metrics
 * cards (total return, max drawdown, Sharpe, win rate).
 *
 * The keyless `sma-cross` strategy computes real SMA-crossover signals from the
 * loaded price history, so this view renders real content with zero API keys.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { BacktestMetrics, BacktestStrategy, EquityPoint } from "@marketmind/shared";
import { fetchBacktest } from "../lib/api";

const STRATEGIES: ReadonlyArray<{ value: BacktestStrategy; label: string }> = [
  { value: "sma-cross", label: "SMA CROSS" },
  { value: "briefs", label: "AGENT BRIEFS" },
];

const STRAT = "#5b9dff";
const BASE = "#8a94a8";

function pct(value: number): string {
  return `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)}%`;
}

function fmtAxisDate(date: string): string {
  return new Date(`${date}T00:00:00`).toLocaleDateString([], { month: "short", year: "2-digit" });
}

interface TipProps {
  active?: boolean;
  payload?: ReadonlyArray<{ payload?: EquityPoint }>;
}

function CurveTip({ active, payload }: TipProps) {
  const p = payload?.[0]?.payload;
  if (!active || !p) return null;
  return (
    <div className="chart-tooltip">
      <div className="d">{p.date}</div>
      <div>
        <span className="k" style={{ color: STRAT }}>
          STRAT
        </span>{" "}
        {p.strategy.toFixed(2)}
      </div>
      <div>
        <span className="k" style={{ color: BASE }}>
          SPY
        </span>{" "}
        {p.baseline.toFixed(2)}
      </div>
    </div>
  );
}

interface MetricCardProps {
  label: string;
  strategy: string;
  baseline: string;
  dir?: "up" | "down" | null;
}

function MetricCard({ label, strategy, baseline, dir }: MetricCardProps) {
  return (
    <div className="bt-metric">
      <div className="bt-metric-k">{label}</div>
      <div className="bt-metric-v" data-dir={dir ?? undefined}>
        {strategy}
      </div>
      <div className="bt-metric-base">SPY {baseline}</div>
    </div>
  );
}

function metricDir(value: number): "up" | "down" {
  return value >= 0 ? "up" : "down";
}

export function BacktestPanel() {
  const [strategy, setStrategy] = useState<BacktestStrategy>("sma-cross");
  const { data, isPending, error } = useQuery({
    queryKey: ["backtest", strategy],
    queryFn: () => fetchBacktest(strategy),
    staleTime: 5 * 60_000,
    retry: 1,
  });

  const s: BacktestMetrics | undefined = data?.metrics.strategy;
  const b: BacktestMetrics | undefined = data?.metrics.baseline;

  return (
    <section className="panel bt-panel">
      <div className="panel-head">
        <h2 className="panel-title">
          <span className="idx">05</span>Backtest
        </h2>
        {data && (
          <div className="chart-head-meta">
            <span className="chart-ticker">{data.tickers.join(" · ")}</span>
            <span className="bt-window">
              {data.from} → {data.to} · {data.tradingDays.toLocaleString()} days ·{" "}
              {data.recommendationCount} signals
            </span>
          </div>
        )}
      </div>

      <div className="range-row">
        {STRATEGIES.map((st) => (
          <button
            key={st.value}
            type="button"
            className="range-btn"
            data-active={st.value === strategy}
            onClick={() => setStrategy(st.value)}
          >
            {st.label}
          </button>
        ))}
      </div>

      {error ? (
        <div className="chart-note">{error instanceof Error ? error.message : String(error)}</div>
      ) : isPending || !data ? (
        <div className="chart-note">replaying signals against history…</div>
      ) : (
        <>
          <div className="chart-box">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={[...data.curve]} margin={{ top: 8, right: 4, bottom: 0, left: 0 }}>
                <CartesianGrid stroke="rgba(120, 150, 200, 0.08)" vertical={false} />
                <XAxis
                  dataKey="date"
                  tickFormatter={fmtAxisDate}
                  tick={{ fill: "#55627a", fontSize: 10 }}
                  tickLine={false}
                  axisLine={{ stroke: "#1b2434" }}
                  minTickGap={48}
                />
                <YAxis
                  domain={["auto", "auto"]}
                  orientation="right"
                  width={58}
                  tickFormatter={(v: number) => v.toFixed(0)}
                  tick={{ fill: "#55627a", fontSize: 10 }}
                  tickLine={false}
                  axisLine={false}
                />
                <Tooltip content={(props) => <CurveTip {...(props as TipProps)} />} />
                <Legend
                  verticalAlign="top"
                  height={24}
                  iconType="plainline"
                  wrapperStyle={{ fontSize: 11, letterSpacing: "0.08em" }}
                />
                <Line
                  type="monotone"
                  name="Strategy"
                  dataKey="strategy"
                  stroke={STRAT}
                  strokeWidth={1.8}
                  dot={false}
                  isAnimationActive={false}
                />
                <Line
                  type="monotone"
                  name="Buy & hold SPY"
                  dataKey="baseline"
                  stroke={BASE}
                  strokeWidth={1.4}
                  strokeDasharray="4 3"
                  dot={false}
                  isAnimationActive={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>

          {s && b && (
            <div className="bt-metrics">
              <MetricCard
                label="Total return"
                strategy={pct(s.totalReturn)}
                baseline={pct(b.totalReturn)}
                dir={metricDir(s.totalReturn)}
              />
              <MetricCard
                label="Max drawdown"
                strategy={pct(s.maxDrawdown)}
                baseline={pct(b.maxDrawdown)}
                dir="down"
              />
              <MetricCard
                label="Sharpe"
                strategy={s.sharpe === null ? "—" : s.sharpe.toFixed(2)}
                baseline={b.sharpe === null ? "—" : b.sharpe.toFixed(2)}
                dir={s.sharpe === null ? null : metricDir(s.sharpe)}
              />
              <MetricCard
                label="Win rate"
                strategy={s.winRate === null ? "—" : `${(s.winRate * 100).toFixed(1)}%`}
                baseline={`${s.trades} trades`}
              />
            </div>
          )}

          <div className="chart-meta">{data.rule}</div>
        </>
      )}
    </section>
  );
}
