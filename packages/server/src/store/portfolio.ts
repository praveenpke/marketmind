/**
 * Persistence for the paper-trading account (DuckDB tables, same single
 * read-write instance as the rest of the server — see index.ts):
 *
 *   paper_account   — one row: cash, starting cash, cumulative realized P&L
 *   paper_positions — one row per open lot (ticker, quantity, avg cost)
 *   paper_trades    — append-only fill history
 *
 * The engine (portfolio/engine.ts) keeps this state in memory and
 * writes through here on every fill; on boot it reloads from these tables.
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import { PAPER_STARTING_CASH, TradeSchema, type Trade, type TradeSide } from "@marketmind/shared";
import type { AccountState, PositionLot } from "../portfolio/math.js";

export async function ensurePortfolioTables(
  conn: DuckDBConnection,
  startingCash: number = PAPER_STARTING_CASH,
): Promise<void> {
  await conn.run(`
    CREATE TABLE IF NOT EXISTS paper_account (
      id            INTEGER PRIMARY KEY CHECK (id = 1),
      cash          DOUBLE NOT NULL,
      starting_cash DOUBLE NOT NULL,
      realized_pnl  DOUBLE NOT NULL DEFAULT 0
    )
  `);
  await conn.run(
    `INSERT INTO paper_account (id, cash, starting_cash) VALUES (1, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    [startingCash, startingCash],
  );
  await conn.run(`
    CREATE TABLE IF NOT EXISTS paper_positions (
      ticker   VARCHAR PRIMARY KEY,
      quantity DOUBLE NOT NULL,
      avg_cost DOUBLE NOT NULL
    )
  `);
  await conn.run("CREATE SEQUENCE IF NOT EXISTS paper_trades_id_seq");
  await conn.run(`
    CREATE TABLE IF NOT EXISTS paper_trades (
      id           BIGINT    PRIMARY KEY DEFAULT nextval('paper_trades_id_seq'),
      ticker       VARCHAR   NOT NULL,
      side         VARCHAR   NOT NULL,
      quantity     DOUBLE    NOT NULL,
      price        DOUBLE    NOT NULL,
      realized_pnl DOUBLE    NOT NULL,
      executed_at  TIMESTAMP NOT NULL DEFAULT current_timestamp
    )
  `);
}

export async function loadAccount(conn: DuckDBConnection): Promise<AccountState> {
  const reader = await conn.runAndReadAll(
    `SELECT cash, starting_cash, realized_pnl, (SELECT count(*) FROM paper_trades)
     FROM paper_account WHERE id = 1`,
  );
  const row = reader.getRows()[0];
  if (!row) throw new Error("paper_account row missing — ensurePortfolioTables not run?");
  return {
    cash: Number(row[0]),
    startingCash: Number(row[1]),
    realizedPnl: Number(row[2]),
    tradeCount: Number(row[3]),
  };
}

export async function loadPositions(conn: DuckDBConnection): Promise<PositionLot[]> {
  const reader = await conn.runAndReadAll(
    "SELECT ticker, quantity, avg_cost FROM paper_positions ORDER BY ticker",
  );
  return reader.getRows().map((row) => ({
    ticker: String(row[0]),
    quantity: Number(row[1]),
    avgCost: Number(row[2]),
  }));
}

export interface FillWrite {
  ticker: string;
  side: TradeSide;
  quantity: number;
  price: number;
  realizedPnl: number;
  /** Account state AFTER the fill. */
  cash: number;
  totalRealizedPnl: number;
  /** Lot state AFTER the fill — null means the lot closed. */
  position: PositionLot | null;
}

/** Write one executed fill through to DuckDB and return the stored Trade. */
export async function persistFill(conn: DuckDBConnection, fill: FillWrite): Promise<Trade> {
  await conn.run("UPDATE paper_account SET cash = ?, realized_pnl = ? WHERE id = 1", [
    fill.cash,
    fill.totalRealizedPnl,
  ]);
  if (fill.position === null) {
    await conn.run("DELETE FROM paper_positions WHERE ticker = ?", [fill.ticker]);
  } else {
    await conn.run(
      `INSERT INTO paper_positions (ticker, quantity, avg_cost) VALUES (?, ?, ?)
       ON CONFLICT (ticker) DO UPDATE SET quantity = excluded.quantity, avg_cost = excluded.avg_cost`,
      [fill.position.ticker, fill.position.quantity, fill.position.avgCost],
    );
  }
  const reader = await conn.runAndReadAll(
    `INSERT INTO paper_trades (ticker, side, quantity, price, realized_pnl)
     VALUES (?, ?, ?, ?, ?)
     RETURNING id, strftime(executed_at, '%Y-%m-%dT%H:%M:%S')`,
    [fill.ticker, fill.side, fill.quantity, fill.price, fill.realizedPnl],
  );
  const row = reader.getRows()[0];
  return TradeSchema.parse({
    id: Number(row?.[0]),
    ticker: fill.ticker,
    side: fill.side,
    quantity: fill.quantity,
    price: fill.price,
    notional: fill.quantity * fill.price,
    realizedPnl: fill.realizedPnl,
    executedAt: String(row?.[1]),
  });
}

/** Most recent fills, newest first. */
export async function recentTrades(conn: DuckDBConnection, limit = 50): Promise<Trade[]> {
  const capped = Math.min(500, Math.max(1, Math.trunc(limit)));
  const reader = await conn.runAndReadAll(
    `SELECT id, ticker, side, quantity, price, realized_pnl,
            strftime(executed_at, '%Y-%m-%dT%H:%M:%S')
     FROM paper_trades ORDER BY id DESC LIMIT ?`,
    [capped],
  );
  return reader.getRows().map((row) =>
    TradeSchema.parse({
      id: Number(row[0]),
      ticker: String(row[1]),
      side: String(row[2]),
      quantity: Number(row[3]),
      price: Number(row[4]),
      notional: Number(row[3]) * Number(row[4]),
      realizedPnl: Number(row[5]),
      executedAt: String(row[6]),
    }),
  );
}
