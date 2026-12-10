// Mock-only checks: pending (unconfirmed) BTC receives/sends show in history and cost basis;  node tools/test-btc-pending.mjs
import assert from "node:assert";
import { rowsFromEsplora, fetchBitcoinRows, firstSeenFor } from "../worker/dap-otp/chainhist.js";
import { computeCostBasis } from "../worker/dap-otp/costbasis.js";
import { eventsFromReceiveCost } from "../taxes-lib.js";

const ME = "bc1q9w8s8j48h00ftng0n3s6j0h4w4wpzk6vw3fzpd", FROM = "352zzNHvsBTaUUNzqB5xbMo8EYdpvHJQB2", TX = "6a8a04e0166471b82dee71343e8cab3ab71d3fc03122b15505262afd9be75c00";
const mk = (confirmed) => ({ txid: TX, fee: 500, status: confirmed ? { confirmed: true, block_height: 950000, block_time: 1796870000 } : { confirmed: false },
  vin: [{ prevout: { scriptpubkey_address: FROM, value: 36803852 } }], vout: [{ scriptpubkey_address: ME, value: 32603 }, { scriptpubkey_address: FROM, value: 36770749 }] });
const kv = new Map(); const env = { OTP_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
let txsNow = [mk(false)], timesCalls = 0;
const f = async (url) => {
  const ok = (j) => ({ ok: true, status: 200, json: async () => j });
  if (url.includes("transaction-times")) { timesCalls++; return ok([1796865658]); }
  if (url.includes("/address/")) return ok(txsNow);
  throw new Error("unexpected " + url);
};
// pending receive is listed, dated by first-seen, same id as the confirmed row
let rows = await fetchBitcoinRows(ME, 71000, env, f);
assert.equal(rows.length, 1); const p = rows[0];
assert.equal(p.status, "pending"); assert.equal(p.pending, true); assert.equal(p.dir, "in"); assert.equal(p.qty, 0.00032603);
assert.equal(p.txHash, TX); assert.equal(p.explorerUrl, "https://mempool.space/tx/" + TX); assert.equal(p.at, new Date(1796865658 * 1000).toISOString()); assert.equal(p.counterparty, FROM);
// first-seen is recorded once and stays stable (even if mempool.space later changes its answer or we are called later)
assert.equal(kv.get("btc:firstseen:v1:" + TX), "1796865658");
const fs2 = await firstSeenFor([TX], env, async () => { throw new Error("must not fetch"); }, () => 1800000000);
assert.equal(fs2[TX], 1796865658);
// no first-seen from mempool.space -> now, recorded once
const env2 = { OTP_KV: { get: async (k) => kv.get("x" + k) ?? null, put: async (k, v) => { kv.set("x" + k, v); } } };
const fs3 = await firstSeenFor(["abc"], env2, async () => ({ ok: false, status: 500 }), () => 1796900000);
assert.equal(fs3.abc, 1796900000);
assert.equal((await firstSeenFor(["abc"], env2, async () => { throw new Error("no"); }, () => 1799999999)).abc, 1796900000);
// cost basis counts the pending receive at the first-seen time, flagged pending
const store = { prices: {}, dirty: false };
const tag = (r) => ({ ...r, bucket: "history" });
const cbF = globalThis.fetch;
globalThis.fetch = async (url) => { const S = new URL(url).searchParams.get("start"); return { ok: true, status: 200, json: async () => [[Math.floor(Date.parse(S) / 1000), 1, 2, 3, 70000, 5]] }; };
let cb = await computeCostBasis(rows.map(tag), { store });
const e = cb.keys["BTC@bitcoin"];
assert.equal(e.receipts.length, 1); assert.equal(e.receipts[0].pending, true); assert.equal(e.remainingQty, 0.00032603);
assert.ok(Math.abs(e.remainingCostUsd - 0.00032603 * 70000) < 1e-3, "cost = amount x price at first seen"); assert.equal(e.receipts[0].at, p.at);
// taxes: a pending receive is not counted yet (counted once confirmed, never twice)
assert.equal(eventsFromReceiveCost(Object.values(cb.keys), { selfBtcTxids: new Set([TX]) }).length, 0);
// it confirms: same id, same lot (no duplicate), confirmed, dated by the block time
txsNow = [mk(true)];
rows = await fetchBitcoinRows(ME, 71000, env, f);
assert.equal(rows.length, 1); assert.equal(rows[0].id, p.id); assert.equal(rows[0].status, "confirmed"); assert.ok(!rows[0].pending); assert.equal(rows[0].at, new Date(1796870000 * 1000).toISOString());
cb = await computeCostBasis(rows.map(tag), { store });
assert.equal(cb.keys["BTC@bitcoin"].receipts.length, 1); assert.ok(!cb.keys["BTC@bitcoin"].receipts[0].pending);
assert.equal(eventsFromReceiveCost(Object.values(cb.keys), { selfBtcTxids: new Set([TX]) }).length, 1);
// a pending send out (no first-seen yet) is skipped, with one it shows as Out
const out = { txid: "ff", status: { confirmed: false }, vin: [{ prevout: { scriptpubkey_address: ME, value: 32603 } }], vout: [{ scriptpubkey_address: FROM, value: 30000 }] };
assert.equal(rowsFromEsplora({ address: ME, txs: [out] }).length, 0);
const o = rowsFromEsplora({ address: ME, txs: [out], firstSeen: { ff: 1796865700 } });
assert.equal(o.length, 1); assert.equal(o[0].dir, "out"); assert.equal(o[0].status, "pending");
globalThis.fetch = cbF;
console.log("btc pending history: ok");
