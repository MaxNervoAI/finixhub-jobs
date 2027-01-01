/**
 * hl-sync-results.mjs
 *
 * Checks all open hyperliquid_trades against Hyperliquid order state.
 * When a position closes (TP or SL hit), updates the trade record with
 * actual P&L and compares against the paper trading outcome.
 *
 * Position-health rules enforced on every run (added 2026-07-31 after a
 * real incident: two overlapping trader runs opened duplicate positions,
 * one duplicate pair's TP filled without anyone noticing for ~5.5h since
 * this job only ran daily, and the filled side's sibling SL order was
 * never cancelled and sat orphaned on the book):
 *
 *   1. On any confirmed fill, cancel the sibling bracket order — a filled
 *      TP leaves no reason for its SL to keep resting, and vice versa.
 *   2. Sweep all real open orders for tracked assets and cancel any that
 *      don't belong to a currently-open DB row — catches orphans left by
 *      anything that predates rule 1, or any other edge case.
 *   3. Flag (log only, never auto-act) if two 'open' rows share the same
 *      opportunity_id — that's a duplicate-open, not a legitimate stack,
 *      and needs a human look since one side may already be mid-resolution.
 *   4. Flag (log only) if more same-direction positions are open for an
 *      asset than the trader's cap allows — should be structurally
 *      impossible after the hl-signal-trader.yml concurrency fix; seeing
 *      it means something else broke.
 *   5. Flag (log only) partial fills (filled > 0 and remaining > 0) — this
 *      system has no partial-position accounting, so a partial fill is
 *      surfaced for visibility rather than silently mishandled.
 *   6. If a tracked TP/SL order comes back `cancelled`/`rejected` (not
 *      filled, not resting) while its trade is still genuinely open,
 *      re-place a fresh one at the same (re-derived) level and update the
 *      DB. Found 2026-08-08: Hyperliquid auto-cancelled a resting TP with
 *      `reduceOnlyCanceled` (likely a transient position-size mismatch
 *      while other same-asset trades stacked/unstacked) — nothing in this
 *      script previously distinguished "cancelled" from "still resting",
 *      so the position sat missing its TP, undetected, for over a week.
 *   7. If price is already past the stop and the trade is still open, close the
 *      remainder at market instead of re-placing a stop (see lib/hl-stop.mjs).
 *      Anything that cannot be fully closed fails the run.
 *
 * Usage: node scripts/hl-sync-results.mjs
 */

import "dotenv/config";
import ccxt from "ccxt";
import { createClient } from "@supabase/supabase-js";
import { fetchCumFundingSinceOpen, fetchFundingContext } from "./lib/hl-funding.mjs";
import { enforceStop, isFlatPositionRejection, placeStopMarket, stopLevel } from "./lib/hl-stop.mjs";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const WALLET_ADDRESS = process.env.HL_WALLET_ADDRESS;
const PRIVATE_KEY = process.env.HL_PRIVATE_KEY;
const TESTNET = process.env.HL_TESTNET !== "false";

if (!SUPABASE_URL || !SUPABASE_KEY || !WALLET_ADDRESS || !PRIVATE_KEY) {
  console.error("[hl-sync] Missing required env vars");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const HL_SYMBOL = { BTC: "BTC/USDC:USDC", ETH: "ETH/USDC:USDC", SOL: "SOL/USDC:USDC" };
const MAX_SAME_DIRECTION = 2; // must match hl-signal-trader.mjs
// Force-close a position once cumulative funding paid reaches this fraction
// of its own $ risk budget — hl-signal-trader.mjs's entry guard blocks new
// entries into a bad funding environment, but a position can still walk into
// one after opening (funding rate moves independently of price). 1.0 means
// "funding alone has now cost as much as the position's intended max loss."
const FUNDING_STOP_FRACTION = parseFloat(process.env.HL_FUNDING_STOP_FRACTION ?? "1.0");

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ── Determine if an HL order is filled or cancelled ──────────────────────────
function orderStatus(order) {
  if (!order) return "unknown";
  if (order.status === "closed" || order.status === "filled") return "filled";
  if (order.status === "canceled" || order.status === "cancelled" || order.status === "rejected") return "cancelled";
  return "open";
}

function isPartialFill(order) {
  return !!order && (order.filled ?? 0) > 0 && (order.remaining ?? 0) > 0;
}

// ── Cancel an order, tolerating "already gone" (filled/cancelled/unknownOid) ──
async function safeCancelOrder(exchange, orderId, symbol, label) {
  if (!orderId) return;
  try {
    await exchange.cancelOrder(orderId, symbol);
    console.log(`[hl-sync] ✓ Cancelled orphaned ${label} order ${orderId}`);
  } catch (e) {
    // Already filled, already cancelled, or purged — not an error worth failing over.
    console.log(`[hl-sync] ${label} order ${orderId} not cancelled (likely already gone): ${e.message}`);
  }
  await sleep(200);
}

// ── Reconstruct the real closing fill from account trade history ─────────────
// Used when the SL/TP order objects are gone (unknownOid) so we can't read
// their fill price directly. Returns null if no matching closing fill is found
// — callers must NOT fabricate a P&L number in that case.
//
// CRITICAL: fills are matched by `order` id against THIS trade's own
// hl_tp_order_id/hl_sl_order_id — never by side+timestamp alone. An earlier
// version filtered by "any closing-side fill since this trade opened", which
// doesn't distinguish this trade's own closing fill from a *different*
// same-asset-same-direction trade's fill that happens to fall in the same
// window. That bug wrongly marked a genuinely-still-open ETH short as closed
// (crediting it with two *other* trades' TP fills) and cancelled its real,
// still-valid SL/TP — leaving a live position naked for hours before a user
// caught it manually. See the wiki bugs log, incident #11 (2026-08-01).
async function reconstructExitFromTrades(exchange, trade, symbol) {
  const ownOrderIds = new Set([trade.hl_tp_order_id, trade.hl_sl_order_id].filter(Boolean).map(String));
  if (!ownOrderIds.size) return null;

  try {
    // Fetch without `since` — Hyperliquid's time-bounded fills endpoint
    // (userFillsByTime, used when `since` is passed) has proven unreliable;
    // the default fills endpoint (userFills, last ~2000 fills) is the
    // battle-tested path.
    const myTrades = await exchange.fetchMyTrades(symbol);
    const ownFills = (myTrades ?? []).filter((t) => ownOrderIds.has(String(t.order)));
    console.log(
      `[hl-sync] ${trade.asset_symbol} ${trade.bias}: fetched ${myTrades?.length ?? 0} raw fill(s) for symbol, ` +
      `${ownFills.length} matched to this trade's own order id(s)`
    );
    if (!ownFills.length) return null;

    const totalQty = ownFills.reduce((s, t) => s + t.amount, 0);
    const notional = ownFills.reduce((s, t) => s + t.amount * t.price, 0);
    if (totalQty <= 0) return null;

    // Only a fill covering the FULL tracked size proves the trade is closed.
    // A partial fill (e.g. a partial TP) is real progress but not a close —
    // see rule 5 (partial-fill visibility) in checkTrade. Fabricating a
    // "closed" result off a partial match is exactly what caused a
    // partially-filled BTC position to get marked fully closed and its
    // still-live remainder left unprotected.
    const size = trade.position_size_contracts;
    if (size && totalQty < size * 0.999) {
      console.warn(
        `[hl-sync] ⚠ PARTIAL FILL via own order(s): ${trade.asset_symbol} ${trade.bias} — ` +
        `${totalQty}/${size} filled. Leaving as open; no partial-position accounting exists yet.`
      );
      return null;
    }

    const lastTs = Math.max(...ownFills.map((t) => t.timestamp));
    return { exitPrice: notional / totalQty, closedAt: new Date(lastTs).toISOString() };
  } catch (e) {
    console.warn(`[hl-sync] Could not reconstruct exit via trade history: ${e.message}`);
    return null;
  }
}

function round(value, decimals) {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

// ── Rule 6: re-place a tracked bracket order the exchange cancelled ──────────
// Only fires for orders that come back explicitly `cancelled`/`rejected` —
// never for orders that are simply resting (`open`) or `unknownOid` (handled
// by the reconstruction path instead). Re-derives the level using the same
// proportional-adjustment math hl-signal-trader.mjs used at entry, so the
// replacement lands at the same real target the original order had.
async function ensureBracketProtection(exchange, trade, symbol, tpOrder, slOrder) {
  const isLong = trade.bias === "long";
  const signalEntry = parseFloat(trade.signal_entry_price);
  const actualEntry = parseFloat(trade.actual_entry_price);
  const ratio = signalEntry ? actualEntry / signalEntry : 1;

  if (trade.hl_tp_order_id && orderStatus(tpOrder) === "cancelled") {
    console.error(`[hl-sync] 🚨 ${trade.asset_symbol} ${trade.bias}: tracked TP order ${trade.hl_tp_order_id} was cancelled by the exchange (not filled) — re-placing.`);
    try {
      const tpPrice = round(parseFloat(trade.signal_tp1) * ratio, 2);
      const closeSide = isLong ? "sell" : "buy";
      const newTp = await exchange.createOrder(symbol, "limit", closeSide, trade.position_size_contracts, tpPrice, {
        postOnly: true,
        reduceOnly: true,
      });
      await supabase.from("hyperliquid_trades").update({ hl_tp_order_id: newTp.id, updated_at: new Date().toISOString() }).eq("id", trade.id);
      console.log(`[hl-sync] ✓ TP re-placed at $${tpPrice} | id:${newTp.id}`);
    } catch (e) {
      // "Reduce only order would increase position" is the exchange telling us
      // the position is FLAT — a reduce-only order can only shrink a position,
      // so it can't be placed when there's nothing to shrink. That is hard
      // proof the trade is already closed, and re-placing the SL on top of it
      // would strand a live order against a position that doesn't exist
      // (exactly what happened on 2026-09-05, leaving two orphaned ETH stops).
      if (isFlatPositionRejection(e)) {
        console.warn(`[hl-sync] ${trade.asset_symbol} ${trade.bias}: TP re-place rejected as reduce-only-would-increase — position is FLAT. Skipping bracket re-placement; the close will be reconciled from trade history below.`);
        return { flat: true };
      }
      console.error(`[hl-sync] ✗ Failed to re-place TP for trade ${trade.id}: ${e.message} — SL still protects, but no profit target is resting.`);
    }
    await sleep(300);
  }

  if (trade.hl_sl_order_id && orderStatus(slOrder) === "cancelled") {
    console.error(`[hl-sync] 🚨 ${trade.asset_symbol} ${trade.bias}: tracked SL order ${trade.hl_sl_order_id} was cancelled by the exchange (not filled) — re-placing immediately, position is UNPROTECTED until this succeeds.`);
    try {
      const slPrice = stopLevel(trade);
      const closeSide = isLong ? "sell" : "buy";
      const newSl = await placeStopMarket(exchange, symbol, closeSide, trade.position_size_contracts, slPrice);
      await supabase.from("hyperliquid_trades").update({ hl_sl_order_id: newSl.id, updated_at: new Date().toISOString() }).eq("id", trade.id);
      console.log(`[hl-sync] ✓ SL re-placed at $${slPrice} | id:${newSl.id}`);
    } catch (e) {
      if (isFlatPositionRejection(e)) {
        console.warn(`[hl-sync] ${trade.asset_symbol} ${trade.bias}: SL re-place rejected as reduce-only-would-increase — position is FLAT, nothing to protect.`);
        return { flat: true };
      }
      console.error(`[hl-sync] ✗✗ FAILED to re-place SL for trade ${trade.id}: ${e.message} — position remains UNPROTECTED. Needs immediate manual attention.`);
    }
    await sleep(300);
  }

  return { flat: false };
}

// ── Rule 7: price is past the stop but the trade is still open ───────────────
// Trades left exposed or unaccounted for; main() fails the run if any exist.
const stopFailures = [];

async function checkBreachedStop(exchange, trade, symbol, tpOrder, slOrder) {
  // A filled bracket is an ordinary close, handled by checkTrade.
  if (orderStatus(tpOrder) === "filled" || orderStatus(slOrder) === "filled") return null;

  let markPx;
  try {
    ({ markPx } = await fetchFundingContext(TESTNET, trade.asset_symbol));
  } catch (e) {
    console.warn(`[hl-sync] Could not fetch mark price for ${trade.asset_symbol}, skipping the stop check: ${e.message}`);
    return null;
  }

  const res = await enforceStop(exchange, trade, symbol, { markPx, tpOrder, slOrder });
  if (res.status === "not_breached") return null;

  const label = `${trade.asset_symbol} ${trade.bias} (trade ${trade.id})`;
  if (res.status !== "closed") {
    const left = res.remaining != null ? ` ${res.remaining} of ${trade.position_size_contracts} not accounted for.` : "";
    console.error(`[hl-sync] 🚨 STOP NOT ENFORCED: ${label}, mark $${markPx} is past the stop $${stopLevel(trade)}.${left} ${res.reason}`);
    stopFailures.push(label);
    // enforceStop cancelled the stop before closing. Let rule 6 put one back now
    // instead of leaving nothing on the book until the next run.
    if (res.status === "incomplete" && slOrder) slOrder.status = "canceled";
    return null;
  }

  console.error(`[hl-sync] 🛑 STOP ENFORCED: ${label}, mark $${markPx} was past the stop $${stopLevel(trade)}. Closed at $${res.exitPrice}`);
  const entry = parseFloat(trade.actual_entry_price);
  const diff = trade.bias === "long" ? res.exitPrice - entry : entry - res.exitPrice;
  const pnl = diff * trade.position_size_contracts;
  return {
    outcome: pnl >= 0 ? "winner" : "loser",
    actual_exit_price: res.exitPrice,
    actual_pnl_usd: parseFloat(pnl.toFixed(2)),
    actual_r: trade.risk_usd ? parseFloat((pnl / trade.risk_usd).toFixed(3)) : null,
    closed_at: new Date().toISOString(),
    days_held: trade.created_at
      ? parseFloat(((Date.now() - new Date(trade.created_at).getTime()) / 86_400_000).toFixed(2))
      : null,
    close_reason: "stop_loss",
  };
}

// ── Funding stop: force-close if funding paid has eaten the risk budget ──────
// Added 2026-08-23 after a live testnet ETH long paid $14.36 in funding
// against a $5 risk budget while its price PnL was only +$2.94 — SL/TP alone
// never would have caught this, since price never moved far enough to trigger
// either. Reads cumFunding directly off the live position (not derivable from
// the DB), so this must run against the exchange, not against stored state.
async function checkFundingStop(exchange, trade, symbol) {
  if (!trade.risk_usd || !trade.position_size_contracts) return null;

  let cumFunding;
  try {
    cumFunding = await fetchCumFundingSinceOpen(TESTNET, WALLET_ADDRESS, trade.asset_symbol);
  } catch (e) {
    console.warn(`[hl-sync] Could not fetch funding for ${trade.asset_symbol}: ${e.message}`);
    return null;
  }
  if (cumFunding == null) return null; // no live position for this coin right now

  // Positive cumFunding = net paid out (a cost). Negative = net received —
  // never a reason to stop.
  const fundingPaid = Math.max(cumFunding, 0);
  const threshold = trade.risk_usd * FUNDING_STOP_FRACTION;
  if (fundingPaid < threshold) return null;

  console.error(
    `[hl-sync] 🛑 FUNDING STOP: ${trade.asset_symbol} ${trade.bias} has paid $${fundingPaid.toFixed(2)} in funding, ` +
    `≥ ${(FUNDING_STOP_FRACTION * 100).toFixed(0)}% of its $${trade.risk_usd} risk budget — closing at market.`
  );

  const isLong = trade.bias === "long";
  const closeSide = isLong ? "sell" : "buy";

  await safeCancelOrder(exchange, trade.hl_tp_order_id, symbol, "TP");
  await safeCancelOrder(exchange, trade.hl_sl_order_id, symbol, "SL");

  const referencePrice = (await exchange.fetchTicker(symbol)).last;
  const closeOrder = await exchange.createOrder(symbol, "market", closeSide, trade.position_size_contracts, referencePrice, {
    reduceOnly: true,
    slippagePercentage: 5,
  });
  const exitPrice = closeOrder.average ?? referencePrice;
  console.log(`[hl-sync] ✓ Funding-stopped at $${exitPrice}`);

  const priceDiff = isLong ? exitPrice - trade.actual_entry_price : trade.actual_entry_price - exitPrice;
  const actualPnlUsd = priceDiff * trade.position_size_contracts;
  const actualR = trade.risk_usd ? actualPnlUsd / trade.risk_usd : null;
  const daysHeld = trade.created_at
    ? (Date.now() - new Date(trade.created_at).getTime()) / (1000 * 60 * 60 * 24)
    : null;

  return {
    outcome: actualPnlUsd >= 0 ? "winner" : "loser",
    actual_exit_price: exitPrice,
    actual_pnl_usd: parseFloat(actualPnlUsd.toFixed(2)),
    actual_r: actualR != null ? parseFloat(actualR.toFixed(3)) : null,
    closed_at: new Date().toISOString(),
    days_held: daysHeld != null ? parseFloat(daysHeld.toFixed(2)) : null,
    close_reason: "funding_stop",
  };
}

// ── Check one open trade ──────────────────────────────────────────────────────
async function checkTrade(exchange, trade) {
  const symbol = HL_SYMBOL[trade.asset_symbol];
  if (!symbol) {
    console.warn(`[hl-sync] Unknown asset ${trade.asset_symbol} for trade ${trade.id}`);
    return null;
  }

  const fundingStop = await checkFundingStop(exchange, trade, symbol);
  if (fundingStop) return fundingStop;

  const isLong = trade.bias === "long";

  // Fetch TP and SL order statuses
  let tpOrder = null;
  let slOrder = null;

  try {
    if (trade.hl_tp_order_id) {
      tpOrder = await exchange.fetchOrder(trade.hl_tp_order_id, symbol);
      await sleep(200);
    }
  } catch (e) {
    console.warn(`[hl-sync] Could not fetch TP order ${trade.hl_tp_order_id}: ${e.message}`);
  }

  try {
    if (trade.hl_sl_order_id) {
      slOrder = await exchange.fetchOrder(trade.hl_sl_order_id, symbol);
      await sleep(200);
    }
  } catch (e) {
    console.warn(`[hl-sync] Could not fetch SL order ${trade.hl_sl_order_id}: ${e.message}`);
  }

  // Rule 5: surface partial fills — no attempt to resolve them, just visibility.
  if (isPartialFill(tpOrder)) {
    console.warn(`[hl-sync] ⚠ PARTIAL FILL: ${trade.asset_symbol} ${trade.bias} TP order ${trade.hl_tp_order_id} — filled ${tpOrder.filled}/${(tpOrder.filled ?? 0) + (tpOrder.remaining ?? 0)}. Leaving as open; no partial-position accounting exists yet.`);
  }
  if (isPartialFill(slOrder)) {
    console.warn(`[hl-sync] ⚠ PARTIAL FILL: ${trade.asset_symbol} ${trade.bias} SL order ${trade.hl_sl_order_id} — filled ${slOrder.filled}/${(slOrder.filled ?? 0) + (slOrder.remaining ?? 0)}. Leaving as open; no partial-position accounting exists yet.`);
  }

  // Rule 7 runs before rule 6: past the stop, a fresh stop order is no protection.
  const breached = await checkBreachedStop(exchange, trade, symbol, tpOrder, slOrder);
  if (breached) return breached;

  // Rule 6: an order that's explicitly cancelled/rejected (not filled, not
  // resting) means the position is missing real protection right now — fix
  // that before doing anything else with this trade this run.
  const bracketState = await ensureBracketProtection(exchange, trade, symbol, tpOrder, slOrder);
  if (bracketState?.flat) {
    console.log(`[hl-sync] ${trade.asset_symbol} ${trade.bias}: exchange reports position flat — reconciling close from trade history.`);
  }

  const tpFilled = orderStatus(tpOrder) === "filled";
  const slFilled = orderStatus(slOrder) === "filled";

  // If neither order explicitly shows filled, only a REAL matched closing
  // fill (from account trade history) can prove the trade is closed.
  // `fetchPositions` returning empty is NOT used as evidence here — it gave
  // a false negative once already (reported a genuinely still-open testnet
  // position as gone), which caused hl-signal-trader.mjs to open a duplicate
  // position on top of a live one. Absence of proof must default to "still
  // open", never to "closed".
  if (!tpFilled && !slFilled) {
    const reconstructed = await reconstructExitFromTrades(exchange, trade, symbol);

    if (reconstructed && trade.actual_entry_price && trade.position_size_contracts) {
      console.log(`[hl-sync] ${trade.asset_symbol} ${trade.bias}: found closing fill in trade history — reconciling`);
      const { exitPrice, closedAt } = reconstructed;
      const priceDiff = isLong
        ? exitPrice - trade.actual_entry_price
        : trade.actual_entry_price - exitPrice;
      const actualPnlUsd = priceDiff * trade.position_size_contracts;
      const actualR = trade.risk_usd ? actualPnlUsd / trade.risk_usd : null;
      const daysHeld = trade.created_at
        ? (new Date(closedAt).getTime() - new Date(trade.created_at).getTime()) / (1000 * 60 * 60 * 24)
        : null;

      // Rule 1: whatever closed this, cancel any bracket orders that are
      // still resting — neither should still make sense once the position
      // is gone by some other means.
      await safeCancelOrder(exchange, trade.hl_tp_order_id, symbol, "TP");
      await safeCancelOrder(exchange, trade.hl_sl_order_id, symbol, "SL");

      return {
        outcome: actualPnlUsd >= 0 ? "winner" : "loser",
        actual_exit_price: exitPrice,
        actual_pnl_usd: parseFloat(actualPnlUsd.toFixed(2)),
        actual_r: actualR != null ? parseFloat(actualR.toFixed(3)) : null,
        closed_at: closedAt,
        days_held: daysHeld != null ? parseFloat(daysHeld.toFixed(2)) : null,
        // Can't tell from trade history alone whether this was the SL, the
        // TP, or a manual/flip close that hl-signal-trader.mjs didn't record
        // itself — 'manual' just means "closed by something other than a
        // bracket order filling, cause unknown".
        close_reason: "manual",
      };
    }

    // No positive proof of closure. It's fine to also note what
    // fetchPositions thinks, purely for visibility — but it must NOT change
    // the outcome. Still open until proven otherwise.
    try {
      const positions = await exchange.fetchPositions([symbol]);
      const positionExists = positions.some((p) => p.symbol === symbol && Math.abs(p.contracts ?? 0) > 0);
      if (!positionExists) {
        console.warn(`[hl-sync] ${trade.asset_symbol} ${trade.bias}: fetchPositions reports no position, but no closing fill found in trade history either — leaving as OPEN and flagging for manual review (do not trust fetchPositions alone)`);
      }
    } catch (_) { /* purely informational, ignore failures */ }

    return null; // still open
  }

  // Determine winner/loser
  const outcome = tpFilled ? "winner" : "loser";
  const exitOrder = tpFilled ? tpOrder : slOrder;
  const actualExit = exitOrder?.average ?? exitOrder?.price ?? null;

  // Rule 1: cancel the sibling order — it filled, its counterpart no longer protects anything real.
  if (tpFilled) {
    await safeCancelOrder(exchange, trade.hl_sl_order_id, symbol, "SL");
  } else {
    await safeCancelOrder(exchange, trade.hl_tp_order_id, symbol, "TP");
  }

  // Calculate P&L
  let actualPnlUsd = null;
  let actualR = null;
  if (actualExit && trade.actual_entry_price && trade.position_size_contracts) {
    const priceDiff = isLong
      ? actualExit - trade.actual_entry_price
      : trade.actual_entry_price - actualExit;
    actualPnlUsd = priceDiff * trade.position_size_contracts;
    actualR = trade.risk_usd ? actualPnlUsd / trade.risk_usd : null;
  }

  const closedAt = exitOrder?.lastTradeTimestamp
    ? new Date(exitOrder.lastTradeTimestamp).toISOString()
    : new Date().toISOString();

  const daysHeld = trade.created_at
    ? (Date.now() - new Date(trade.created_at).getTime()) / (1000 * 60 * 60 * 24)
    : null;

  return {
    outcome,
    actual_exit_price: actualExit,
    actual_pnl_usd: actualPnlUsd ? parseFloat(actualPnlUsd.toFixed(2)) : null,
    actual_r: actualR ? parseFloat(actualR.toFixed(3)) : null,
    closed_at: closedAt,
    days_held: daysHeld ? parseFloat(daysHeld.toFixed(2)) : null,
    close_reason: tpFilled ? "take_profit" : "stop_loss",
  };
}

// ── Fetch paper trading result for comparison ─────────────────────────────────
async function fetchPaperResult(opportunityId) {
  if (!opportunityId) return {};
  const { data } = await supabase
    .from("opportunity_performance")
    .select("final_status, risk_reward_ratio")
    .eq("id", opportunityId)
    .single();
  if (!data) return {};
  const paperR = data.final_status === "winner"
    ? parseFloat(data.risk_reward_ratio ?? 0)
    : data.final_status === "loser" ? -1 : null;
  return { paper_outcome: data.final_status, paper_r: paperR };
}

// ── Log comparison ────────────────────────────────────────────────────────────
function logComparison(trade, result, paper) {
  const hlStr = `HL: ${result.outcome} ${result.actual_r != null ? (result.actual_r > 0 ? "+" : "") + result.actual_r + "R" : ""}`;
  const paperStr = paper.paper_outcome
    ? `Paper: ${paper.paper_outcome} ${paper.paper_r != null ? (paper.paper_r > 0 ? "+" : "") + paper.paper_r + "R" : ""}`
    : "Paper: pending";
  const match = paper.paper_outcome === result.outcome ? "✓ match" : "✗ diverged";
  console.log(`[hl-sync] ${trade.asset_symbol} ${trade.bias.toUpperCase()} CLOSED | ${hlStr} | ${paperStr} | ${match}`);
}

// ── Rule 3 + 4: structural health checks over whatever is open AFTER syncing ──
async function runHealthChecks() {
  const { data: openTrades } = await supabase
    .from("hyperliquid_trades")
    .select("id, asset_symbol, bias, opportunity_id, created_at")
    .eq("outcome", "open")
    .eq("environment", TESTNET ? "testnet" : "mainnet");

  if (!openTrades?.length) return;

  // Rule 3: duplicate opportunity_id among currently-open rows.
  const byOpportunity = new Map();
  for (const t of openTrades) {
    if (!t.opportunity_id) continue;
    if (!byOpportunity.has(t.opportunity_id)) byOpportunity.set(t.opportunity_id, []);
    byOpportunity.get(t.opportunity_id).push(t);
  }
  for (const [oppId, rows] of byOpportunity) {
    if (rows.length > 1) {
      console.error(
        `[hl-sync] 🚨 CRITICAL: ${rows.length} open trades share the same opportunity_id (${oppId}) — ` +
        `this is a duplicate-open, not a legitimate stack. IDs: ${rows.map((r) => r.id).join(", ")}. ` +
        `Not auto-closing (one side may already be mid-resolution) — needs manual review.`
      );
    }
  }

  // Rule 4: same-direction cap violation.
  const byAssetBias = new Map();
  for (const t of openTrades) {
    const key = `${t.asset_symbol}:${t.bias}`;
    if (!byAssetBias.has(key)) byAssetBias.set(key, []);
    byAssetBias.get(key).push(t);
  }
  for (const [key, rows] of byAssetBias) {
    if (rows.length > MAX_SAME_DIRECTION) {
      console.error(
        `[hl-sync] 🚨 CRITICAL: ${key} has ${rows.length} concurrent open positions, exceeding the cap of ${MAX_SAME_DIRECTION}. ` +
        `IDs: ${rows.map((r) => r.id).join(", ")}. This should be structurally impossible — investigate immediately.`
      );
    }
  }
}

// ── Rule 2: cancel any resting order that doesn't belong to a currently-open row ──
async function sweepOrphanedOrders(exchange) {
  const { data: openTrades } = await supabase
    .from("hyperliquid_trades")
    .select("hl_tp_order_id, hl_sl_order_id")
    .eq("outcome", "open")
    .eq("environment", TESTNET ? "testnet" : "mainnet");

  const trackedIds = new Set();
  for (const t of openTrades ?? []) {
    if (t.hl_tp_order_id) trackedIds.add(String(t.hl_tp_order_id));
    if (t.hl_sl_order_id) trackedIds.add(String(t.hl_sl_order_id));
  }

  let orphansFound = 0;
  for (const [asset, symbol] of Object.entries(HL_SYMBOL)) {
    let orders;
    try {
      orders = await exchange.fetchOpenOrders(symbol);
    } catch (e) {
      console.warn(`[hl-sync] Could not fetch open orders for ${asset}: ${e.message}`);
      continue;
    }
    for (const o of orders) {
      if (!o.reduceOnly) continue; // only bracket (TP/SL) orders are ours to manage
      if (trackedIds.has(String(o.id))) continue;
      orphansFound++;
      console.warn(`[hl-sync] Found orphaned ${asset} order ${o.id} (${o.side} @ ${o.price ?? o.triggerPrice}) — not tracked by any open trade`);
      await safeCancelOrder(exchange, o.id, symbol, `orphaned ${asset}`);
    }
    await sleep(300);
  }

  if (orphansFound === 0) {
    console.log("[hl-sync] Orphan sweep: none found.");
  } else {
    console.log(`[hl-sync] Orphan sweep: cancelled ${orphansFound} orphaned order(s).`);
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log(`\n[hl-sync] ══════════════════════════════════════`);
  console.log(`[hl-sync] Hyperliquid Results Sync`);
  console.log(`[hl-sync] ${TESTNET ? "TESTNET" : "MAINNET"}`);
  console.log(`[hl-sync] ══════════════════════════════════════\n`);

  const exchange = new ccxt.hyperliquid({
    walletAddress: WALLET_ADDRESS,
    privateKey: PRIVATE_KEY,
    sandbox: TESTNET,
  });
  await exchange.loadMarkets();

  // Fetch all open HL trades
  const { data: openTrades, error } = await supabase
    .from("hyperliquid_trades")
    .select("*")
    .eq("outcome", "open");

  if (error) throw new Error(`Supabase fetch error: ${error.message}`);
  console.log(`[hl-sync] Checking ${openTrades?.length ?? 0} open trade(s)...\n`);

  let synced = 0;
  let stillOpen = 0;
  // Writes that failed AFTER the position was already closed on the exchange.
  // These are the dangerous ones: the trade is irreversibly closed in reality
  // but the DB still says 'open', and nothing retries. Must fail the run.
  const failedWrites = [];

  for (const trade of openTrades ?? []) {
    console.log(`[hl-sync] Checking ${trade.asset_symbol} ${trade.bias} (opened ${trade.signal_date})...`);
    try {
      const result = await checkTrade(exchange, trade);

      if (!result) {
        console.log(`[hl-sync] → Still open`);
        stillOpen++;
        await sleep(500);
        continue;
      }

      const paper = await fetchPaperResult(trade.opportunity_id);
      logComparison(trade, result, paper);

      const { error: updateErr } = await supabase
        .from("hyperliquid_trades")
        .update({
          ...result,
          ...paper,
          updated_at: new Date().toISOString(),
        })
        .eq("id", trade.id);

      if (updateErr) {
        // The exchange side is already done — a lost write here permanently
        // diverges the DB from reality. Silently swallowing this is what let
        // two funding-stopped ETH shorts sit as 'open' from 2026-09-05 until
        // a manual audit found them (close_reason='funding_stop' was missing
        // from the CHECK constraint for ~2 weeks after the funding stop
        // shipped). Record it and fail the run so it is visible immediately.
        console.error(
          `[hl-sync] 🚨 LOST WRITE for trade ${trade.id} (${trade.asset_symbol} ${trade.bias}): ${updateErr.message}\n` +
          `[hl-sync]    Position is ALREADY CLOSED on the exchange but the DB still says 'open'. ` +
          `Intended update: ${JSON.stringify({ ...result, ...paper })}`
        );
        failedWrites.push({ id: trade.id, symbol: trade.asset_symbol, bias: trade.bias, message: updateErr.message });
      } else {
        synced++;
      }
    } catch (e) {
      console.error(`[hl-sync] Error checking trade ${trade.id}: ${e.message}`);
    }
    await sleep(800);
  }

  console.log(`\n[hl-sync] Done. Synced: ${synced} | Still open: ${stillOpen}`);
  if (synced > 0) {
    console.log(`\n[hl-sync] Run this query in Supabase to compare paper vs real:`);
    console.log(`SELECT signal_date, asset_symbol, bias, signal_quality_score, actual_r, outcome as hl_outcome, paper_outcome, paper_r, actual_r - paper_r as r_delta FROM hyperliquid_trades ORDER BY signal_date DESC;`);
  }

  console.log(`\n[hl-sync] Running orphaned-order sweep...`);
  await sweepOrphanedOrders(exchange);

  console.log(`\n[hl-sync] Running structural health checks...`);
  await runHealthChecks();

  if (stopFailures.length) {
    console.error(`\n[hl-sync] 🚨 ${stopFailures.length} trade(s) past their stop and still open: ${stopFailures.join(", ")}. Check them on Hyperliquid.`);
    process.exitCode = 1;
  }

  if (failedWrites.length) {
    console.error(
      `\n[hl-sync] 🚨 ${failedWrites.length} trade(s) closed on the exchange but FAILED to persist:`
    );
    for (const f of failedWrites) {
      console.error(`[hl-sync]   - ${f.id} (${f.symbol} ${f.bias}): ${f.message}`);
    }
    console.error(`[hl-sync] These rows are still marked 'open' and will not self-heal. Fix and backfill manually.`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("[hl-sync] Fatal:", err.message);
  process.exit(1);
});
