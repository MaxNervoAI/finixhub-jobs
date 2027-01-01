/**
 * hl-stop.mjs
 *
 * Stop-loss placement and enforcement, shared by hl-signal-trader.mjs (entry)
 * and hl-sync-results.mjs (reconciliation).
 *
 * Why this exists: both scripts used to place stops with ccxt order type
 * "stop", which ccxt sends to Hyperliquid as a stop-LIMIT (`isMarket: false`)
 * with the limit equal to the trigger. Once price gapped past the level, the
 * triggered sell sat above the market and could not fill. A BTC long opened
 * 2026-11-13 with a $15 risk stayed open until 2026-12-10 and was recorded at
 * about -11R, while the sync job kept re-placing the same unfillable order.
 */

// Worst price accepted once a stop fires, as a fraction of the trigger price.
// A stop must exit, so this is wide on purpose.
const STOP_SLIPPAGE = "0.1";
const CLOSE_SLIPPAGE = "0.05";
const MAX_CLOSE_ATTEMPTS = 3;
const SIZE_TOLERANCE = 0.001; // same 0.1% tolerance as reconstructExitFromTrades

const round2 = (v) => Math.round(v * 100) / 100;

/** Stop level scaled from the signal's entry to the real fill price. */
export function stopLevel(trade) {
  const signalEntry = parseFloat(trade.signal_entry_price);
  const actualEntry = parseFloat(trade.actual_entry_price);
  const ratio = signalEntry ? actualEntry / signalEntry : 1;
  return round2(parseFloat(trade.signal_sl) * ratio);
}

export function isStopBreached(bias, markPx, slPrice) {
  if (!Number.isFinite(markPx) || !Number.isFinite(slPrice)) return false;
  return bias === "long" ? markPx <= slPrice : markPx >= slPrice;
}

// Hyperliquid rejects a reduce-only order with this when the position is flat.
// Treated as positive evidence of closure — unlike fetchPositions, which the
// sync job deliberately distrusts, this is the exchange refusing a write.
export function isFlatPositionRejection(err) {
  return /reduce only order would increase position/i.test(err?.message ?? "");
}

/** Place a reduce-only stop that executes at MARKET when triggered. */
export function placeStopMarket(exchange, symbol, side, amount, triggerPrice) {
  return exchange.createOrder(symbol, "market", side, amount, triggerPrice, {
    stopLossPrice: triggerPrice,
    reduceOnly: true,
    slippage: STOP_SLIPPAGE,
  });
}

/**
 * If price is already past the stop and the trade is still open, close what is
 * left at market. Re-placing a stop there cannot restore the intended risk.
 *
 * Returns:
 *   { status: "not_breached" }
 *   { status: "unknown", reason }            nothing touched, needs a look
 *   { status: "closed", exitPrice }          size-weighted over every fill
 *   { status: "incomplete", remaining, reason } still exposed or unaccounted
 */
export async function enforceStop(exchange, trade, symbol, { markPx, tpOrder, slOrder, log = console }) {
  const slPrice = stopLevel(trade);
  if (!isStopBreached(trade.bias, markPx, slPrice)) return { status: "not_breached" };

  // An order we cannot read may have closed this trade already. Closing again
  // would eat into another tranche of the same asset, so stop here.
  if ((trade.hl_sl_order_id && !slOrder) || (trade.hl_tp_order_id && !tpOrder)) {
    return { status: "unknown", reason: "could not read the tracked TP/SL order" };
  }

  // Cancel first, then re-read: a fill can land between the two.
  const legs = [];
  for (const [id, snapshot] of [[trade.hl_tp_order_id, tpOrder], [trade.hl_sl_order_id, slOrder]]) {
    if (!id) continue;
    try { await exchange.cancelOrder(id, symbol); } catch { /* already filled or cancelled */ }
    let order = snapshot;
    try { order = await exchange.fetchOrder(id, symbol); } catch (e) {
      log.warn(`[hl-stop] Could not re-read order ${id}, using the earlier copy: ${e.message}`);
    }
    if (order?.filled > 0) legs.push({ qty: order.filled, price: order.average ?? order.price });
  }

  const size = parseFloat(trade.position_size_contracts);
  const closeSide = trade.bias === "long" ? "sell" : "buy";
  const remaining = () => size - legs.reduce((s, l) => s + l.qty, 0);
  let reason = "market close did not fill completely";

  for (let i = 0; i < MAX_CLOSE_ATTEMPTS && remaining() > size * SIZE_TOLERANCE; i++) {
    try {
      const reference = (await exchange.fetchTicker(symbol)).last;
      const close = await exchange.createOrder(symbol, "market", closeSide, remaining(), reference, {
        reduceOnly: true,
        slippage: CLOSE_SLIPPAGE,
      });
      if (close.filled > 0) legs.push({ qty: close.filled, price: close.average ?? reference });
    } catch (e) {
      reason = e.message;
      if (isFlatPositionRejection(e)) break;
    }
  }

  const left = remaining();
  if (left > size * SIZE_TOLERANCE) return { status: "incomplete", remaining: left, reason };

  const qty = legs.reduce((s, l) => s + l.qty, 0);
  return { status: "closed", exitPrice: legs.reduce((s, l) => s + l.qty * l.price, 0) / qty };
}
