/**
 * CLI entry for the technicals agent.
 *
 * Usage:  npm run agent:technicals -- AAPL
 * Prints the TechnicalsReport (every stat cited with its SQL) as pretty JSON.
 */
import { computeTechnicals, openMarketDb } from "./technicals.js";

const ticker = process.argv[2];
if (!ticker) {
  console.error("Usage: npm run agent:technicals -- <TICKER>   e.g. npm run agent:technicals -- AAPL");
  process.exit(1);
}

try {
  const conn = await openMarketDb();
  const report = await computeTechnicals(conn, ticker);
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
