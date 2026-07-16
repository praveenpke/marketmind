/**
 * Paper-trading portfolio panel: virtual $100k account summary, positions
 * table with live P&L (server recomputes on every held-ticker tick and pushes
 * a snapshot over the WebSocket — cells flash on each update), and recent
 * fill history (refetched only when the fill count changes).
 */
import { useQuery } from "@tanstack/react-query";
import type { PortfolioPosition, PortfolioSnapshot, Trade } from "@marketmind/shared";
import { fetchPortfolio } from "../lib/api";

const money = (v: number): string =>
  v.toLocaleString([], { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const signed = (v: number): string => `${v >= 0 ? "+" : "−"}$${money(Math.abs(v))}`;

const pnlDir = (v: number): "up" | "down" | "flat" => (v > 0 ? "up" : v < 0 ? "down" : "flat");

function PositionRow({ position }: { position: PortfolioPosition }) {
  const dir = pnlDir(position.unrealizedPnl);
  const pct = position.costBasis !== 0 ? (position.unrealizedPnl / position.costBasis) * 100 : 0;
  return (
    <tr className="pos-row">
      <td className="pos-ticker">{position.ticker}</td>
      <td className="num">{position.quantity.toLocaleString()}</td>
      <td className="num">{money(position.avgCost)}</td>
      <td className="num">{position.lastPrice !== null ? money(position.lastPrice) : "—"}</td>
      <td className="num">{money(position.marketValue)}</td>
      {/* key restarts the flash animation on every server P&L push */}
      <td className="num pos-pnl" data-dir={dir} key={position.lastQuoteAt ?? "cold"}>
        {signed(position.unrealizedPnl)}
        <span className="pos-pct">
          {pct >= 0 ? "+" : "−"}
          {Math.abs(pct).toFixed(2)}%
        </span>
      </td>
    </tr>
  );
}

function FillRow({ trade }: { trade: Trade }) {
  return (
    <li className="fill">
      <span className="fill-side" data-side={trade.side}>
        {trade.side}
      </span>
      <span className="fill-desc">
        {trade.quantity.toLocaleString()} {trade.ticker} @ ${money(trade.price)}
      </span>
      {trade.side === "sell" && (
        <span className="fill-pnl" data-dir={pnlDir(trade.realizedPnl)}>
          {signed(trade.realizedPnl)}
        </span>
      )}
      <span className="fill-time">
        {new Date(trade.executedAt).toLocaleTimeString([], { hour12: false })}
      </span>
    </li>
  );
}

export interface PortfolioPanelProps {
  /** Live snapshot from the WebSocket; null until the first push. */
  portfolio: PortfolioSnapshot | null;
}

export function PortfolioPanel({ portfolio }: PortfolioPanelProps) {
  // Fill history only changes when a trade executes — key the query on the
  // snapshot's tradeCount so ticks don't cause refetch storms.
  const { data } = useQuery({
    queryKey: ["portfolio-trades", portfolio?.tradeCount ?? 0],
    queryFn: fetchPortfolio,
    staleTime: Infinity,
  });
  const trades = data?.trades ?? [];

  return (
    <section className="panel portfolio">
      <div className="panel-head">
        <h2 className="panel-title">
          <span className="idx">04</span>Paper trading
        </h2>
        {portfolio && (
          <div className="chart-head-meta">
            <span className="chart-last">${money(portfolio.equity)}</span>
            <span className="chart-change" data-dir={pnlDir(portfolio.totalPnl) === "down" ? "down" : "up"}>
              {signed(portfolio.totalPnl)}
            </span>
          </div>
        )}
      </div>
      <div className="panel-body">
        {!portfolio ? (
          <p className="pipeline-idle">awaiting account snapshot…</p>
        ) : (
          <>
            <div className="acct-stats">
              <div className="stat">
                <span className="stat-k">Cash</span>
                <span className="stat-v">${money(portfolio.cash)}</span>
              </div>
              <div className="stat">
                <span className="stat-k">Positions</span>
                <span className="stat-v">${money(portfolio.marketValue)}</span>
              </div>
              <div className="stat">
                <span className="stat-k">Realized P&L</span>
                <span className="stat-v" data-dir={pnlDir(portfolio.realizedPnl)}>
                  {signed(portfolio.realizedPnl)}
                </span>
              </div>
              <div className="stat">
                <span className="stat-k">Unrealized P&L</span>
                <span className="stat-v" data-dir={pnlDir(portfolio.unrealizedPnl)}>
                  {signed(portfolio.unrealizedPnl)}
                </span>
              </div>
              <div className="stat">
                <span className="stat-k">Equity</span>
                <span className="stat-v">${money(portfolio.equity)}</span>
              </div>
            </div>

            {portfolio.positions.length === 0 ? (
              <p className="pipeline-idle">
                No open positions — the account starts with ${money(portfolio.startingCash)} virtual
                cash. <span className="cmd">Use the paper ticket on the chart or a research brief.</span>
              </p>
            ) : (
              <table className="positions">
                <thead>
                  <tr>
                    <th>Ticker</th>
                    <th className="num">Qty</th>
                    <th className="num">Avg cost</th>
                    <th className="num">Last</th>
                    <th className="num">Mkt value</th>
                    <th className="num">Unrealized P&L</th>
                  </tr>
                </thead>
                <tbody>
                  {portfolio.positions.map((p) => (
                    <PositionRow key={p.ticker} position={p} />
                  ))}
                </tbody>
              </table>
            )}

            {trades.length > 0 && (
              <details className="appendix fills-appendix" open>
                <summary>Fill history · {portfolio.tradeCount} trades</summary>
                <ul className="fills">
                  {trades.map((t) => (
                    <FillRow key={t.id} trade={t} />
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
      </div>
    </section>
  );
}
