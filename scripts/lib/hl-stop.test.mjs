// Run: node --test scripts/lib/hl-stop.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import ccxt from "ccxt";
import { placeStopMarket, enforceStop, stopLevel, isStopBreached } from "./hl-stop.mjs";

const S = "BTC/USDC:USDC";
const quiet = { warn() {}, log() {}, error() {} };
const trade = {
  bias: "long", signal_entry_price: 68800, actual_entry_price: 69306.6, signal_sl: 67000,
  position_size_contracts: 0.01, hl_tp_order_id: "tp", hl_sl_order_id: "sl",
};
const open = { status: "open", filled: 0 };

/** Fake exchange. `closes` is a queue of market-close results (Error = throw). */
function fake({ orders = {}, closes = [] } = {}) {
  const calls = [];
  return {
    calls,
    async cancelOrder(id) { calls.push(["cancel", id]); },
    async fetchOrder(id) { return orders[id] ?? open; },
    async fetchTicker() { return { last: 49000 }; },
    async createOrder(symbol, type, side, amount, price, params) {
      calls.push(["create", type, side, +amount.toFixed(8), params]);
      const r = closes.shift();
      if (r instanceof Error) throw r;
      return r;
    },
  };
}
const run = (ex, over = {}) =>
  enforceStop(ex, trade, S, { markPx: 49000, tpOrder: open, slOrder: open, log: quiet, ...over });

// Real ccxt request builder, no network: this is what Hyperliquid receives.
test("a stop is sent to Hyperliquid as a stop-market order", async () => {
  const ex = new ccxt.hyperliquid({
    walletAddress: "0x" + "1".repeat(40), privateKey: "0x" + "1".repeat(64), // dummy, nothing is sent
  });
  ex.setMarkets([{
    id: "3", baseId: "3", symbol: S, base: "BTC", quote: "USDC", settle: "USDC", type: "swap",
    swap: true, spot: false, contract: true, active: true, info: {},
    precision: { amount: 0.00001, price: 1 }, limits: {},
  }]);
  ex.priceToPrecision = (_s, p) => String(Math.round(Number(p)));
  let sent;
  ex.createOrder = async (...a) => { const [symbol, type, side, amount, price, params] = a;
    sent = ex.createOrdersRequest([{ symbol, type, side, amount, price, params }]).action.orders[0];
    return { id: "1" }; };
  await placeStopMarket(ex, S, "sell", 0.00833, 67493);
  assert.deepEqual(sent.t, { trigger: { isMarket: true, triggerPx: "67493", tpsl: "sl" } });
  assert.equal(sent.r, true);
  assert.ok(Number(sent.p) < 67493, "a sell stop must accept a price below its trigger");
});

test("the stop level scales to the real fill, and breach respects direction", () => {
  assert.equal(stopLevel(trade), 67493.35);
  assert.equal(isStopBreached("long", 67000, 67493), true);
  assert.equal(isStopBreached("long", 68000, 67493), false);
  assert.equal(isStopBreached("short", 68000, 67493), true);
  assert.equal(isStopBreached("short", 67000, 67493), false);
  assert.equal(isStopBreached("long", NaN, 67493), false);
});

test("price on the safe side of the stop: nothing is touched", async () => {
  const ex = fake();
  assert.deepEqual(await run(ex, { markPx: 70000 }), { status: "not_breached" });
  assert.equal(ex.calls.length, 0);
});

test("breached with a resting stop: brackets cancelled, full size closed at market", async () => {
  const ex = fake({ closes: [{ filled: 0.01, average: 48900 }] });
  const r = await run(ex);
  assert.equal(r.status, "closed");
  assert.equal(Math.round(r.exitPrice), 48900);
  assert.deepEqual(ex.calls.slice(0, 2), [["cancel", "tp"], ["cancel", "sl"]]);
  assert.deepEqual(ex.calls[2].slice(0, 4), ["create", "market", "sell", 0.01]);
  assert.equal(ex.calls[2][4].reduceOnly, true);
});

test("a 10% partial stop fill: only the rest is closed, exit price is blended", async () => {
  const ex = fake({
    orders: { sl: { status: "canceled", filled: 0.001, average: 67000 } },
    closes: [{ filled: 0.009, average: 49000 }],
  });
  const r = await run(ex);
  assert.equal(ex.calls[2][3], 0.009);
  assert.equal(Math.round(r.exitPrice), 50800);
});

test("the stop fills during the cancel: no second close is sent", async () => {
  const ex = fake({ orders: { sl: { status: "closed", filled: 0.01, average: 67400 } } });
  const r = await run(ex);
  assert.equal(Math.round(r.exitPrice), 67400);
  assert.equal(ex.calls.filter((c) => c[0] === "create").length, 0);
});

test("a thin book is retried for the remainder", async () => {
  const ex = fake({ closes: [{ filled: 0.004, average: 49000 }, { filled: 0.006, average: 48000 }] });
  const r = await run(ex);
  assert.equal(r.status, "closed");
  assert.equal(ex.calls.at(-1)[3], 0.006);
  assert.equal(Math.round(r.exitPrice), 48400);
});

test("a close that never completes is reported, not recorded as closed", async () => {
  const miss = { filled: 0 };
  const r = await run(fake({ closes: [miss, miss, miss] }));
  assert.equal(r.status, "incomplete");
  assert.equal(r.remaining, 0.01);
});

test("a flat position stops the retries and is not recorded as closed", async () => {
  const ex = fake({ closes: [new Error("Reduce only order would increase position")] });
  assert.equal((await run(ex)).status, "incomplete");
  assert.equal(ex.calls.filter((c) => c[0] === "create").length, 1);
});

test("an unreadable tracked order: nothing is cancelled or closed", async () => {
  const ex = fake();
  assert.equal((await run(ex, { slOrder: null })).status, "unknown");
  assert.equal(ex.calls.length, 0);
});

test("shorts close with a buy", async () => {
  const ex = fake({ closes: [{ filled: 0.01, average: 71000 }] });
  await enforceStop(ex, { ...trade, bias: "short", signal_sl: 70000 }, S,
    { markPx: 72000, tpOrder: open, slOrder: open, log: quiet });
  assert.equal(ex.calls[2][2], "buy");
});
