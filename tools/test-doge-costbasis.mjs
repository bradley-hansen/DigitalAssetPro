// DOGE receive-time cost basis (Bradley's rules) + KV price store + history cache that must explain the balance. Mocks only; no network, no keys.
import assert from "node:assert";
import { computeCostBasis, loadPriceStore, savePriceStore, COST_KEY } from "../worker/dap-otp/costbasis.js";
import { rowsFromDogechain, dogeRowsNet, DOGE_ADDRESS, DOGE_VIEW_KEY } from "../worker/dap-otp/doge.js";
import { loadChainActivity } from "../worker/dap-otp/activity.js";
let n = 0; const ok = (m) => { n++; console.log("ok", n, m); };
function makeEnv() { const m = new Map(); return { m, env: { OTP_KV: { get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } } } }; }
const realFetch = globalThis.fetch;
const RECV_AT = "2026-12-11T21:17:34.000Z", T = Math.floor(Date.parse(RECV_AT) / 1000), MIN = T - (T % 60);
const recv = { id: "r1", symbol: "DOGE", chain: "doge", source: "onchain", dir: "in", type: "deposit", qty: 9213.14857796, at: RECV_AT, txHash: "72a9", status: "confirmed", bucket: "history" };

// 1) cold Worker: the receive price comes from KV (no Coinbase call needed)
{
  const { env } = makeEnv();
  await env.OTP_KV.put(COST_KEY("DOGE"), JSON.stringify({ prices: { ["DOGE|" + MIN]: { price: 0.04716, exact: true, source: "kv" } } }));
  globalThis.fetch = async () => { throw new Error("network down"); };
  const store = await loadPriceStore(env, "DOGE");
  const cb = await computeCostBasis([recv], { store });
  const e = cb.keys["DOGE@doge"];
  assert.ok(e && e.unpriced === 0 && Math.abs(e.remainingCostUsd - 434.492087) < 1e-5, JSON.stringify(e));
  ok("cold Worker: DOGE receive priced from the KV price store ($434.49 for 9,213.14857796 DOGE at $0.04716)");
}
// 2) first read fetches Coinbase and persists to KV; a provisional (candle still open) price is not kept
{
  const { env, m } = makeEnv();
  globalThis.fetch = async (url) => ({ ok: true, json: async () => [[MIN, 0.046, 0.048, 0.047, 0.04716, 1000]] });
  const store = await loadPriceStore(env, "DOGE");
  const cb = await computeCostBasis([recv], { store });
  await savePriceStore(env, "DOGE", store);
  assert.ok(cb.keys["DOGE@doge"].unpriced === 0);
  const kept = JSON.parse(m.get(COST_KEY("DOGE")));
  assert.ok(kept.prices["DOGE|" + MIN] && kept.prices["DOGE|" + MIN].price === 0.04716 && !kept.prices["DOGE|" + MIN].provisional);
  ok("first read prices the receive at the Coinbase DOGE-USD 1-minute candle and saves it in KV");
  const now = new Date(); const at2 = now.toISOString(); const t2 = Math.floor(now.getTime() / 1000); const m2 = t2 - (t2 % 60);
  globalThis.fetch = async () => ({ ok: true, json: async () => [[m2, 1, 1, 1, 0.05, 1]] });
  const s2 = await loadPriceStore(env, "DOGE");
  const cb2 = await computeCostBasis([recv, { ...recv, id: "r2", txHash: "new", at: at2, qty: 10 }], { store: s2 });
  await savePriceStore(env, "DOGE", s2);
  assert.ok(cb2.keys["DOGE@doge"].unpriced === 0, "provisional price is used for this answer");
  assert.ok(!JSON.parse(m.get(COST_KEY("DOGE"))).prices["DOGE|" + m2], "provisional price is not stored");
  ok("a price read while the receive's minute is still open is used now but not stored (re-read once the candle closes)");
}
// 3) Bradley's rules: partial send removes proportional cost; full send wipes it; next receive starts fresh. dogechain rows (no recipient) still count as sends.
{
  globalThis.fetch = async () => { throw new Error("no network"); };
  const prices = { ["DOGE|" + MIN]: { price: 0.04, exact: true } };
  const t3 = T + 3600, m3 = t3 - (t3 % 60), t4 = T + 7200, m4 = t4 - (t4 % 60);
  prices["DOGE|" + m4] = { price: 0.05, exact: true };
  const d = { success: 1, transactions: [
    { hash: "in1", value: "1000", time: T, block: 10 },
    { hash: "out1", value: "-250", time: t3, block: 11 },
  ] };
  const rows = rowsFromDogechain({ address: DOGE_ADDRESS, d }).map((r) => ({ ...r, bucket: "history" }));
  assert.ok(rows.find((r) => r.dir === "out").sendOut === true);
  let e = (await computeCostBasis(rows, { store: { prices: { ...prices }, dirty: false } })).keys["DOGE@doge"];
  assert.ok(Math.abs(e.remainingQty - 750) < 1e-9 && Math.abs(e.remainingCostUsd - 30) < 1e-9, JSON.stringify(e));
  ok("partial send (dogechain row, no recipient) removes its share: 1,000 @ $0.04 = $40, send 250 -> 750 left, $30 cost");
  const d2 = { success: 1, transactions: [...d.transactions, { hash: "out2", value: "-750", time: t3 + 60, block: 12 }, { hash: "in2", value: "100", time: t4, block: 13 }] };
  e = (await computeCostBasis(rowsFromDogechain({ d: d2 }).map((r) => ({ ...r, bucket: "history" })), { store: { prices: { ...prices }, dirty: false } })).keys["DOGE@doge"];
  assert.ok(e.sends[1].allOfBalance && Math.abs(e.remainingQty - 100) < 1e-9 && Math.abs(e.remainingCostUsd - 5) < 1e-9, JSON.stringify(e));
  ok("full send wipes the cost basis; the next receive starts fresh at its own price (100 @ $0.05 = $5)");
  assert.ok(Math.abs(dogeRowsNet(rowsFromDogechain({ d: d2 })) - 100) < 1e-9);
  ok("dogeRowsNet = receives - sends");
}
// 4) history cache made before the newest receive no longer hides it: the cached rows must explain the DOGE balance the card shows
{
  const { env, m } = makeEnv();
  let calls = 0;
  const fetcher = async () => { calls++; return [recv]; };
  await loadChainActivity(env, "doge", DOGE_ADDRESS, {}, fetcher);
  const ck = [...m.keys()].find((x) => x.includes("doge"));
  m.set(ck, JSON.stringify({ at: new Date(Date.now() - 30000).toISOString(), rows: [] }));   // 30s-old cache from before the receive
  const plain = await loadChainActivity(env, "doge", DOGE_ADDRESS, {}, fetcher);
  assert.equal(calls, 1); assert.equal(plain.rows.length, 0);
  const explains = (rows) => Math.abs(dogeRowsNet(rows) - 9213.14857796) < 1e-6;
  const p = await loadChainActivity(env, "doge", DOGE_ADDRESS, {}, fetcher, { explains });
  assert.equal(calls, 2); assert.equal(p.rows.length, 1);
  ok("a fresh-but-incomplete DOGE history cache (balance 9,213.14857796, cached rows net 0) is re-read at once");
  m.set(ck, JSON.stringify({ at: new Date(Date.now() - 5000).toISOString(), rows: [] }));
  await loadChainActivity(env, "doge", DOGE_ADDRESS, {}, fetcher, { explains });
  assert.equal(calls, 2);
  ok("re-read at most once per 20s (no explorer hammering while it catches up)");
  void DOGE_VIEW_KEY;
}
globalThis.fetch = realFetch;
console.log("all", n, "DOGE cost-basis checks passed");
