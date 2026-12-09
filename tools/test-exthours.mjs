// Mock-only checks for extended-hours orders and prices. Run: node tools/test-exthours.mjs  (never talks to Robinhood)
import assert from "node:assert/strict";
import { validateOrder } from "../worker/dap-otp/orders.js";
import { approvalFields, orderHash } from "../worker/dap-otp/approval-core.js";
import { buildExt, sessionAt } from "../worker/dap-otp/exthours.js";

const wed = new Date("2026-12-09T20:00:00Z"), sat = new Date("2026-12-12T20:00:00Z");
const base = { assetClass: "stock", side: "buy", symbol: "AAPL", amountType: "shares", amount: 2, orderType: "limit", limitPrice: 300 };
const ok = validateOrder({ ...base, marketHours: "extended_hours" }, wed);
assert.equal(ok.order.marketHours, "extended_hours");
assert.equal(validateOrder({ ...base, extendedHours: true }, wed).order.marketHours, "extended_hours");
assert.equal(validateOrder(base, wed).order.marketHours, undefined);                                   // regular hours unchanged
assert.equal(validateOrder({ ...base, orderType: "market", limitPrice: null, marketHours: "extended_hours" }, wed).error, "extended_hours_limit_only");
assert.equal(validateOrder({ ...base, limitPrice: undefined, marketHours: "extended_hours" }, wed).error, "invalid_limit_price");
assert.equal(validateOrder({ ...base, amountType: "dollars", amount: 50, marketHours: "extended_hours" }, wed).error, "stock_dollar_orders_market_only");
assert.equal(validateOrder({ ...base, amount: 1.5, marketHours: "extended_hours" }, wed).error, "stock_limit_whole_shares");
assert.equal(validateOrder({ ...base, assetClass: "crypto", symbol: "BTC", amount: 0.01, marketHours: "extended_hours" }, wed).error, "extended_hours_stocks_only");
assert.equal(validateOrder({ ...base, marketHours: "all_day_hours" }, wed).error, "invalid_market_hours");
assert.equal(validateOrder({ ...base, marketHours: "extended_hours" }, sat).error, "extended_hours_closed");
// approval hash: unchanged for regular orders, different (and bound) for extended-hours orders
const o1 = { id: "ord_x", ...validateOrder(base, wed).order };
const o2 = { id: "ord_x", ...ok.order };
assert.ok(!("marketHours" in approvalFields("robinhood", o1)));
assert.notEqual(await orderHash("robinhood", o1), await orderHash("robinhood", o2));

// prices: synthetic Yahoo-shaped data (regular day 14:30-21:00 UTC, pre 09:00-14:30, post 21:00-01:00)
const D = Date.parse("2026-12-09T00:00:00Z") / 1000;
const per = { pre: [[{ start: D + 9 * 3600, end: D + 14.5 * 3600 }]], regular: [[{ start: D + 14.5 * 3600, end: D + 21 * 3600 }]], post: [[{ start: D + 21 * 3600, end: D + 25 * 3600 }]] };
const ts = [D + 10 * 3600, D + 11 * 3600, D + 15 * 3600, D + 20.9 * 3600, D + 22 * 3600];
const chart = { meta: { tradingPeriods: per }, timestamp: ts, indicators: { quote: [{ close: [101, 102, 103, 104, 105] }] } };
assert.equal(buildExt(chart, null, D + 12 * 3600).ext.kind, "premarket");
assert.equal(buildExt(chart, null, D + 12 * 3600).ext.price, 102);
assert.equal(buildExt(chart, null, D + 16 * 3600).ext, null);                        // regular hours: nothing
const ah = buildExt(chart, null, D + 22.5 * 3600);
assert.equal(ah.session, "after_hours"); assert.equal(ah.ext.kind, "after_hours"); assert.equal(ah.ext.price, 105);
assert.equal(ah.ext.close, 104); assert.equal(ah.ext.change, 1);                    // baseline = last regular bar when no official daily
const dly = { timestamp: [D + 14.5 * 3600], indicators: { quote: [{ close: [103.5] }] } };
assert.equal(buildExt(chart, dly, D + 22.5 * 3600).ext.close, 103.5);               // official close preferred
assert.equal(buildExt(chart, dly, D + 26 * 3600).session, "closed");
assert.equal(buildExt(chart, dly, D + 26 * 3600).ext.live, false);
assert.equal(sessionAt(chart.meta, D + 12 * 3600), "premarket");
console.log("exthours tests passed");
