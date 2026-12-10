// Mock-only check: BabyDoge receives on TON are priced from the BabyDoge/TON pool (never the BSC pool), with their own cache key.  node tools/test-babydoge-ton-cost.mjs
import assert from "node:assert";
const urls = [];
globalThis.fetch = async (url) => {
  urls.push(String(url));
  const ok = (j) => ({ ok: true, status: 200, json: async () => j });
  // last trade before the receives: 2026-12-10T13:31:47Z (candle 13:31), receives at 15:16:55Z and 15:18:55Z
  if (url.includes("/networks/ton/pools/EQCBMaivtspMOH1xD4HeUUa86osOO1u9ReubYUgZ1knxHH8s/ohlcv/minute")) return ok({ data: { attributes: { ohlcv_list: [[1796909460, 1.7279e-10, 1.7303e-10, 1.7279e-10, 1.73033413503772e-10, 3.27]] } } });
  if (url.includes("/networks/bsc/")) return ok({ data: { attributes: { ohlcv_list: [[Math.floor(Date.parse("2026-12-10T15:16:00Z") / 1000), 2.1e-10, 2.1e-10, 2.1e-10, 2.11e-10, 5]] } } });
  throw new Error("unexpected " + url);
};
const { computeCostBasis } = await import("../worker/dap-otp/costbasis.js");
const row = (h, at, qty, chain) => ({ source: "onchain", txHash: h, symbol: "BABYDOGE", chain, qty, dir: "in", at, counterparty: "UQx", bucket: "history" });
const store = { prices: {}, dirty: false };
const cb = await computeCostBasis([
  row("2cbb", "2026-12-10T15:16:55.000Z", 1, "ton"),
  row("e5c5", "2026-12-10T15:18:55.000Z", 5364994436207.376649067, "ton"),
  row("0xbsc", "2026-12-10T15:16:30.000Z", 1000, "bsc"),
], { store });
const e = cb.keys["BABYDOGE@ton"];
assert.ok(e && e.unpriced === 0);
assert.strictEqual(e.receipts[0].price, 1.73033413503772e-10); assert.strictEqual(e.receipts[0].exact, false);
assert.ok(/BabyDoge\/TON pool/.test(e.receipts[0].source) && /last trade before/.test(e.receipts[0].source));
assert.ok(Math.abs(e.usd - 928.32) < 0.01, String(e.usd));
assert.strictEqual(cb.keys["BABYDOGE@bsc"].receipts[0].price, 2.11e-10);   // BSC keeps the BSC pool
assert.ok(Object.keys(store.prices).some((k) => k.startsWith("BABYDOGE@ton|")) && Object.keys(store.prices).some((k) => /^BABYDOGE\|/.test(k)));
console.log("ok: BabyDoge on TON cost basis mock checks passed", e.usd);
