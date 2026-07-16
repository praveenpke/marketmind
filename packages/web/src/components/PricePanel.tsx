/**
 * Price history panel: Recharts area chart over `GET /api/prices/:ticker`
 * (daily Stooq OHLCV downsampled server-side in DuckDB) with a
 * 1M/6M/1Y/5Y/MAX range switcher.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { Candle, PriceRange } from "@marketmind/shared";
import { fetchPriceHistory } from "../lib/api";
import { TradeTicket } from "./TradeTicket";

const RANGES: ReadonlyArray<{ value: PriceRange; label: string }> = [
  { value: "1m", label: "1M" },
  { value: "6m", label: "6M" },
  { value: "1y", label: "1Y" },
  { value: "5y", label: "5Y" },
  { value: "max", label: "MAX" },
];

const UP = "#37d986";
const DOWN = "#ff5d6c";

function fmtAxisDate(date: string, range: PriceRange): string {
  const d = new Date(`${date}T00:00:00`);
  if (range === "1m" || range === "6m") {
    return d.toLocaleDateString([], { month: "short", day: "numeric" });
  }
  return d.toLocaleDateString([], { month: "short", year: "2-digit" });
}

function fmtPrice(value: number): string {
  return value >= 1000 ? value.toFixed(0) : value.toFixed(2);
}

interface TipProps {
  active?: boolean;
  payload?: ReadonlyArray<{ payload?: Candle }>;
}

function ChartTip({ active, payload }: TipProps) {
  const bar = payload?.[0]?.payload;
  if (!active || !bar) return null;
  return (
    <div className="chart-tooltip">
      <div className="d">{bar.date}</div>
      <div>
        <span className="k">O</span> {fmtPrice(bar.open)} <span className="k">H</span> {fmtPrice(bar.high)}
      </div>
      <div>
        <span className="k">L</span> {fmtPrice(bar.low)} <span className="k">C</span> {fmtPrice(bar.close)}
      </div>
      <div>
        <span className="k">Vol</span> {Intl.NumberFormat([], { notation: "compact" }).format(bar.volume)}
      </div>
    </div>
  );
}

export interface PricePanelProps {
  ticker: string;
  /** Latest live quote (WebSocket) — feeds the paper ticket estimate. */
  livePrice: number | null;
}

export function PricePanel({ ticker, livePrice }: PricePanelProps) {
  const [range, setRange] = useState<PriceRange>("1y");
  const { data, isPending, error } = useQuery({
    queryKey: ["prices", ticker, range],
    queryFn: () => fetchPriceHistory(ticker, range),
    staleTime: 5 * 60_000,
    retry: 1,
  });

  const candles = data?.candles ?? [];
  const first = candles[0];
  const last = candles[candles.length - 1];
  const changePct = first && last && first.close !== 0 ? ((last.close - first.close) / first.close) * 100 : null;
  const dir: "up" | "down" = changePct !== null && changePct < 0 ? "down" : "up";
  const stroke = dir === "up" ? UP : DOWN;

  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="panel-title">
          <span className="idx">01</span>Price history
        </h2>
        <div className="chart-head-meta">
          <span className="chart-ticker">{ticker}</span>
          {last && <span className="chart-last">{fmtPrice(last.close)}</span>}
          {changePct !== null && (
            <span className="chart-change" data-dir={dir}>
              {changePct >= 0 ? "+" : ""}
              {changePct.toFixed(2)}%
            </span>
          )}
        </div>
      </div>
      <div className="range-row">
        {RANGES.map((r) => (
          <button
            key={r.value}
            type="button"
            className="range-btn"
            data-active={r.value === range}
            onClick={() => setRange(r.value)}
          >
            {r.label}
          </button>
        ))}
      </div>
      {error ? (
        <div className="chart-note">{error instanceof Error ? error.message : String(error)}</div>
      ) : isPending || candles.length === 0 ? (
        <div className="chart-note">{isPending ? "loading candles…" : "no price history"}</div>
      ) : (
        <div className="chart-box">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={[...candles]} margin={{ top: 8, right: 4, bottom: 0, left: 0 }}>
              <defs>
                <linearGradient id={`fill-${dir}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={stroke} stopOpacity={0.28} />
                  <stop offset="100%" stopColor={stroke} stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke="rgba(120, 150, 200, 0.08)" vertical={false} />
              <XAxis
                dataKey="date"
                tickFormatter={(d: string) => fmtAxisDate(d, range)}
                tick={{ fill: "#55627a", fontSize: 10 }}
                tickLine={false}
                axisLine={{ stroke: "#1b2434" }}
                minTickGap={48}
              />
              <YAxis
                domain={["auto", "auto"]}
                orientation="right"
                width={58}
                tickFormatter={fmtPrice}
                tick={{ fill: "#55627a", fontSize: 10 }}
                tickLine={false}
                axisLine={false}
              />
              <Tooltip content={(props) => <ChartTip {...(props as TipProps)} />} cursor={{ stroke: "#263349" }} />
              <Area
                type="monotone"
                dataKey="close"
                stroke={stroke}
                strokeWidth={1.6}
                fill={`url(#fill-${dir})`}
                dot={false}
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      )}
      {data && (
        <div className="chart-meta">
          {data.sourceBars.toLocaleString()} DAILY BARS → {data.candles.length} CANDLES · STOOQ OHLCV VIA DUCKDB
        </div>
      )}
      <TradeTicket ticker={ticker} lastPrice={livePrice} />
    </section>
  );
}
