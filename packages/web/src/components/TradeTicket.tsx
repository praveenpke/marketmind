/**
 * Paper-trading buy/sell ticket: whole-share market orders filled server-side
 * at the latest live quote. Rendered on both the chart view (PricePanel) and
 * the research view (BriefView). Rejections (overspend/oversell, no live
 * quote yet) come back as clear API errors and render inline; the resulting
 * account snapshot arrives over the WebSocket, so no refetching here.
 */
import { useEffect, useState } from "react";
import type { TradeSide } from "@marketmind/shared";
import { submitTrade } from "../lib/api";

export interface TradeTicketProps {
  ticker: string;
  /** Latest live quote for the estimate readout (null before the first tick). */
  lastPrice: number | null;
}

interface TicketNote {
  kind: "fill" | "reject";
  text: string;
}

export function TradeTicket({ ticker, lastPrice }: TradeTicketProps) {
  const [quantity, setQuantity] = useState(10);
  const [busy, setBusy] = useState<TradeSide | null>(null);
  const [note, setNote] = useState<TicketNote | null>(null);

  // A stale fill/rejection message about another ticker would mislead.
  useEffect(() => setNote(null), [ticker]);

  const valid = Number.isInteger(quantity) && quantity > 0;

  const place = async (side: TradeSide): Promise<void> => {
    if (!valid || busy !== null) return;
    setBusy(side);
    setNote(null);
    try {
      const { trade } = await submitTrade({ ticker, side, quantity });
      setNote({
        kind: "fill",
        text: `${side === "buy" ? "Bought" : "Sold"} ${trade.quantity} ${trade.ticker} @ $${trade.price.toFixed(2)} — $${trade.notional.toFixed(2)}`,
      });
    } catch (error) {
      setNote({ kind: "reject", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="ticket-wrap">
      <div className="ticket">
        <span className="ticket-label">Paper ticket</span>
        <span className="ticket-ticker">{ticker}</span>
        <input
          type="number"
          className="ticket-qty"
          min={1}
          step={1}
          value={quantity}
          onChange={(e) => setQuantity(Number(e.target.value))}
          aria-label="shares"
        />
        <span className="ticket-est">
          {lastPrice !== null && valid ? `≈ $${(quantity * lastPrice).toFixed(2)}` : "awaiting tick"}
        </span>
        <button
          type="button"
          className="ticket-btn"
          data-side="buy"
          disabled={!valid || busy !== null}
          onClick={() => void place("buy")}
        >
          {busy === "buy" ? "…" : "Buy"}
        </button>
        <button
          type="button"
          className="ticket-btn"
          data-side="sell"
          disabled={!valid || busy !== null}
          onClick={() => void place("sell")}
        >
          {busy === "sell" ? "…" : "Sell"}
        </button>
      </div>
      {note && (
        <div className="ticket-note" data-kind={note.kind}>
          {note.text}
        </div>
      )}
    </div>
  );
}
