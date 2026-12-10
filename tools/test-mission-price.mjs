// Mock-only checks for mission-price.js (browser reads of the MISSION/TON pool): node tools/test-mission-price.mjs
import assert from "node:assert";
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
const m = await import("../mission-price.js");
const E = "EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c";
const trades = { data: [{ attributes: { block_timestamp: "2026-12-10T06:15:44Z", from_token_address: E, to_token_address: m.MISSION_MASTER, price_to_in_usd: "0.00000000827757184792248", is_anomalous: false } },
  { attributes: { block_timestamp: "2026-12-10T07:00:00Z", from_token_address: E, to_token_address: m.MISSION_MASTER, price_to_in_usd: "1", is_anomalous: true } }] };
const candles = [[1796883300, 7.6965082567006e-09, 8.27757184792248e-09, 7.6965082567006e-09, 8.27757184792248e-09, 0.084], [1796844000, 8e-9, 8e-9, 7.6965082567006e-09, 7.6965082567006e-09, 0.077]];
let calls = 0;
const f = async (url) => {
  calls++;
  const ok = (j) => ({ ok: true, status: 200, json: async () => j });
  if (url.endsWith("/trades")) return ok(trades);
  if (url.includes("/ohlcv/minute")) { const b = Number(new URL(url).searchParams.get("before_timestamp")); return ok({ data: { attributes: { ohlcv_list: candles.filter((c) => c[0] <= b) } } }); }
  throw new Error("unexpected " + url);
};
assert.deepStrictEqual(await m.missionLastTrade(f), { price: 8.27757184792248e-9, asOf: "2026-12-10T06:15:44.000Z", kind: "trade" });
assert.strictEqual(await m.missionLastTrade(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })), null);
// receive-time price: no trade in that minute -> the pool's last trade before it; cached after the first read
const p = await m.missionPriceAt("2026-12-10T15:17:19.000Z", f);
assert.strictEqual(p.price, 8.27757184792248e-9); assert.strictEqual(p.exact, false); assert.strictEqual(p.candleStart, "2026-12-10T06:15:00.000Z");
const n = calls; await m.missionPriceAt("2026-12-10T15:17:50.000Z", f); assert.strictEqual(calls, n, "same minute is cached");
assert.deepStrictEqual(await m.missionPriceAt("2026-12-10T15:17:19.000Z", async () => ({ ok: false, status: 404, json: async () => ({}) })), p);
// an exact minute
const px = await m.missionPriceAt("2026-12-10T06:15:30.000Z", f); assert.strictEqual(px.exact, true);
// re-pricing a Worker cost-basis entry whose receipts came back unpriced
const entry = { symbol: "MISSION", chain: "ton", unpriced: 2, usd: null, remainingQty: 0, remainingCostUsd: 0, avgCost: null, sends: [],
  receipts: [{ at: "2026-12-10T15:17:19.000Z", qty: 1, price: null, costUsd: null }, { at: "2026-12-10T15:19:57.000Z", qty: 14734520422.379711, price: null, costUsd: null }] };
const e2 = await m.fillMissionEntry(entry, f);
assert.strictEqual(e2.unpriced, 0); assert.strictEqual(e2.remainingQty, 14734520423.379711);
assert.ok(Math.abs(e2.usd - 14734520423.379711 * 8.27757184792248e-9) < 1e-4, String(e2.usd)); assert.ok(Math.abs(e2.usd - 121.97) < 0.01);
// priced receipts untouched; a pool that can't be read leaves them unpriced (never guessed)
assert.strictEqual(await m.fillMissionEntry(e2, f), e2);
store.clear();
const e3 = await m.fillMissionEntry(entry, async () => ({ ok: false, status: 404, json: async () => ({}) }));
assert.strictEqual(e3.unpriced, 2); assert.strictEqual(e3.usd, null);
// a send removes cost in proportion
const e4 = await m.fillMissionEntry({ ...entry, sends: [{ at: "2026-12-10T16:00:00.000Z", qty: 7367260211.6898555 }] }, f);
assert.ok(Math.abs(e4.remainingQty - 7367260211.6898555) < 1e-3); assert.ok(Math.abs(e4.usd - 60.98) < 0.01);
console.log("ok: mission-price.js mock checks passed");
