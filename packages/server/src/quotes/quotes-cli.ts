/**
 * WebSocket quote-relay smoke client.
 *
 * Usage:  npm run quotes:watch -- AAPL [MSFT ...] [--count 3]
 *
 * Connects to ws://localhost:$PORT/ws/quotes (PORT default 5174), subscribes
 * the given tickers, prints relay messages, and exits 0 after receiving
 * `--count` quotes (default 1) or 1 with a timeout after 60s.
 */
import WebSocket from "ws";
import { QuoteRelayMessageSchema } from "@marketmind/shared";

const args = process.argv.slice(2);
const countIndex = args.indexOf("--count");
const wanted = countIndex >= 0 ? Number(args[countIndex + 1] ?? 1) : 1;
const tickers = args.filter((a, i) => !a.startsWith("--") && i !== countIndex + 1);
if (tickers.length === 0) {
  console.error("Usage: npm run quotes:watch -- <TICKER> [TICKER ...] [--count N]");
  process.exit(1);
}

const port = Number(process.env["PORT"] ?? 5174);
const url = `ws://localhost:${port}/ws/quotes`;
const ws = new WebSocket(url);
let received = 0;

const timeout = setTimeout(() => {
  console.error(`Timed out after 60s with ${received}/${wanted} quotes.`);
  process.exit(1);
}, 60_000);

ws.on("open", () => {
  console.log(`connected ${url} — subscribing ${tickers.join(", ")}`);
  ws.send(JSON.stringify({ type: "subscribe", tickers }));
});

ws.on("message", (raw) => {
  const message = QuoteRelayMessageSchema.parse(JSON.parse(String(raw)));
  console.log(`[${new Date().toISOString()}]`, JSON.stringify(message));
  if (message.type === "quote" && ++received >= wanted) {
    clearTimeout(timeout);
    ws.close();
    process.exit(0);
  }
});

ws.on("error", (err) => {
  console.error(`socket error: ${err.message} — is the server running (npm run dev:server)?`);
  process.exit(1);
});
