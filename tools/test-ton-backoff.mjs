// Mock-only checks: TON history reads back off on 429/5xx, fall back TonAPI -> toncenter, and the last good cached history is kept.  node tools/test-ton-backoff.mjs
import assert from "node:assert";
import * as t from "../worker/dap-otp/ton.js";
import { loadChainActivity } from "../worker/dap-otp/activity.js";

const waits = [];
t._setSleepForTests(async (ms) => { waits.push(ms); });
const MY = t.TON_ADDRESS, mine = t.tonRaw(MY);
const b64 = (hex) => Buffer.from(hex, "hex").toString("base64");
const res = (status, body, headers = {}) => ({ ok: status >= 200 && status < 300, status, headers: { get: (k) => headers[String(k).toLowerCase()] ?? null }, json: async () => body });

// 1. getJsonBackoff: 429, 503, then 200 -> three calls, waits grow (1.1s, 2.2s plus jitter < 0.2s); 404 and 400 are never retried; Retry-After wins
{
  let n = 0; waits.length = 0;
  const f = async () => (++n === 1 ? res(429, {}) : n === 2 ? res(503, {}) : res(200, { v: 1 }));
  assert.deepStrictEqual(await t.getJsonBackoff("http://x", f), { v: 1 }); assert.strictEqual(n, 3);
  assert.ok(waits[0] >= 1100 && waits[0] < 1300 && waits[1] >= 2200 && waits[1] < 2400, JSON.stringify(waits));
  for (const st of [404, 400]) { n = 0; await assert.rejects(() => t.getJsonBackoff("http://x", async () => { n++; return res(st, {}); }), new RegExp("http_" + st)); assert.strictEqual(n, 1); }
  n = 0; waits.length = 0; await t.getJsonBackoff("http://x", async () => (++n === 1 ? res(429, {}, { "retry-after": "3" }) : res(200, {})));
  assert.ok(waits[0] >= 3000 && waits[0] < 3300, JSON.stringify(waits));
  n = 0; await assert.rejects(() => t.getJsonBackoff("http://x", async () => { n++; return res(429, {}); }, undefined, undefined), /http_429/); assert.strictEqual(n, 3);
  n = 0; assert.deepStrictEqual(await t.getJsonBackoff("http://x", async () => { if (++n === 1) throw new Error("timeout"); return res(200, { ok: 1 }); }), { ok: 1 });   // a network error / timeout is retried too
}

// 2. fetchTonRows: TonAPI keeps answering 429 for 2 tries then works -> its rows, no fallback needed
const SENDER = "0:" + "11".repeat(32), TR = "ab".repeat(32), TR2 = "cd".repeat(32);
const events = { events: [{ event_id: TR, timestamp: 1796915461, in_progress: false, actions: [{ type: "TonTransfer", status: "ok", TonTransfer: { sender: { address: SENDER }, recipient: { address: mine }, amount: 1000000000 } }] }] };
{
  let n = 0;
  waits.length = 0;
  const f = async (u) => { if (!u.includes("tonapi.io")) return res(429, {}); return ++n < 3 ? res(429, {}) : res(200, events); };
  const rows = await t.fetchTonRows(MY, { TON: 1 }, f);
  assert.strictEqual(rows.length, 1); assert.strictEqual(rows.source, "tonapi"); assert.strictEqual(n, 3);
  assert.deepStrictEqual(rows.trail, ["tonapi_429", "actions_429", "split_429", "tonapi_429#2", "actions_429#2", "split_429#2"]);
  assert.deepStrictEqual(waits.filter((w) => w === 1500 || w === 3000), [1500, 3000], "the whole round is repeated after growing pauses (other hosts are tried in between, not the same one hammered)");
}

// 3. TonAPI and toncenter /actions both limited: toncenter /transactions + /jetton/transfers (MISSION and BabyDoge) answer; the jetton deposits come through
{
  const tx = { account: mine, hash: b64("aa".repeat(32)), trace_id: b64(TR), now: 1796915461, description: {}, in_msg: { source: SENDER, destination: mine, value: "1000000000", bounced: false, opcode: null } };
  const jt = (master, trace, amount, now) => ({ source: SENDER, destination: mine, amount, jetton_master: master, transaction_now: now, transaction_aborted: false, trace_id: b64(trace) });
  const seen = [];
  const f = async (u) => {
    seen.push(u);
    if (u.includes("tonapi.io") || u.includes("/actions")) return res(429, {});
    if (u.includes("/transactions")) return res(200, { transactions: [tx] });
    if (u.includes("/jetton/transfers")) {
      return res(200, { jetton_transfers: u.includes("jetton_master=" + t.BABYDOGE_TON_MASTER) ? [jt(t.tonRaw(t.BABYDOGE_TON_MASTER).toUpperCase(), TR2, "5364994436207376649067", 1796915935)] : [jt(t.tonRaw(t.MISSION_MASTER).toUpperCase(), "ef".repeat(32), "39965178000000000", 1796915839)] });
    }
    throw new Error("unexpected " + u);
  };
  const rows = await t.fetchTonRows(MY, {}, f);
  assert.strictEqual(rows.source, "toncenter_split"); assert.deepStrictEqual(rows.trail, ["tonapi_429", "actions_429"]);
  assert.deepStrictEqual(rows.map((r) => [r.symbol, r.dir, r.qty, r.chain]).sort(), [["BABYDOGE", "in", 5364994436207.377, "ton"], ["MISSION", "in", 39965178, "ton"], ["TON", "in", 1, "ton"]].sort());
  // an aborted jetton transfer and a spam jetton master are never listed
  assert.deepStrictEqual(t.rowsFromToncenterJettonTransfers({ address: MY, transfers: [{ ...jt(t.tonRaw(t.BABYDOGE_TON_MASTER), TR2, "1", 1796915935), transaction_aborted: true }, jt("0:" + "99".repeat(32), TR2, "5", 1796915935)] }), []);
}

// 4. every source limited in round one, TonAPI recovers in round two -> rows; never recovers -> one error naming each step
{
  let calls = 0;
  const f = async (u) => { if (u.includes("tonapi.io/v2/accounts")) calls++; return calls < 3 ? res(429, {}) : u.includes("tonapi.io/v2/accounts") ? res(200, events) : res(429, {}); };
  const rows = await t.fetchTonRows(MY, {}, f);
  assert.strictEqual(rows.length, 1);
  // a source that never answers inside the time budget: stops early instead of waiting for ever
  let late = 0; await assert.rejects(() => t.fetchTonRows(MY, {}, async () => { late++; return res(429, {}); }, { budgetMs: 1000 }), /http_429/); assert.ok(late <= 8, "late=" + late);
  await assert.rejects(() => t.fetchTonRows(MY, {}, async () => res(429, {})), /^Error: http_429\+actions_429\+split_429\+v2_429\+tonapi_bc_429$/);
  await assert.rejects(() => t.fetchTonRows(MY, {}, async () => res(503, {})), /http_503\+actions_503\+split_503/);
}

// 5. last good history is kept: a failed refresh serves the cached rows (marked stale), never wipes them, and doesn't hammer the sources during the cool-down
{
  const store = new Map(); const env = { OTP_KV: { get: async (k) => store.get(k) ?? null, put: async (k, v) => { store.set(k, v); } } };
  const row = (id, at) => ({ id, symbol: "TON", at, qty: 1, chain: "ton" });
  let fetches = 0, fail = false;
  const fetcher = async () => { fetches++; if (fail) throw new Error("http_429+actions_429"); const r = [row("a", "2026-12-10T15:00:00.000Z"), row("b", "2026-12-10T15:05:00.000Z")]; Object.defineProperty(r, "source", { value: "tonapi", enumerable: false }); return r; };
  const opts = { failCooldownMs: 45000 };
  let p = await loadChainActivity(env, "ton", MY, {}, fetcher, opts);
  assert.strictEqual(p.rows.length, 2); assert.strictEqual(p.sync.source, "tonapi"); assert.strictEqual(p.sync.served, "refresh");
  // cache goes stale (older than the 5-minute freshness), the refresh fails: rows kept, flagged stale, error + failure time recorded
  const key = [...store.keys()][0]; const rec = JSON.parse(store.get(key)); rec.at = new Date(Date.now() - 10 * 60000).toISOString(); store.set(key, JSON.stringify(rec));
  fail = true; fetches = 0;
  p = await loadChainActivity(env, "ton", MY, {}, fetcher, opts);
  assert.strictEqual(p.rows.length, 2); assert.ok(p.rows.every((r) => r.stale)); assert.strictEqual(p.stale, true); assert.match(p.error, /http_429/); assert.strictEqual(p.sync.served, "stale_error"); assert.strictEqual(fetches, 1);
  assert.strictEqual(JSON.parse(store.get(key)).rows.length, 2, "cached rows untouched");
  p = await loadChainActivity(env, "ton", MY, {}, fetcher, opts);   // inside the cool-down: served from cache without touching the sources
  assert.strictEqual(fetches, 1); assert.strictEqual(p.sync.served, "stale_cooldown"); assert.strictEqual(p.rows.length, 2);
  // cool-down over and the sources answer again: new rows are merged in, the old ones are kept
  const rec2 = JSON.parse(store.get(key)); rec2.failAt = new Date(Date.now() - 60000).toISOString(); store.set(key, JSON.stringify(rec2));
  fail = false;
  const fetcher2 = async () => { fetches++; const r = [row("c", "2026-12-10T15:20:00.000Z")]; Object.defineProperty(r, "source", { value: "toncenter_actions", enumerable: false }); return r; };
  p = await loadChainActivity(env, "ton", MY, {}, fetcher2, opts);
  assert.deepStrictEqual(p.rows.map((r) => r.id).sort(), ["a", "b", "c"]); assert.strictEqual(p.stale, false); assert.strictEqual(p.sync.source, "toncenter_actions"); assert.strictEqual(JSON.parse(store.get(key)).failAt, undefined);
  // no cache at all and a failing refresh: empty + the error, and other chains (no cool-down option) behave as before
  const env2 = { OTP_KV: { get: async () => null, put: async () => {} } };
  p = await loadChainActivity(env2, "ton", MY, {}, async () => { throw new Error("boom"); }, opts);
  assert.deepStrictEqual([p.rows.length, p.error, p.stale], [0, "boom", false]);
}
console.log("ok: ton backoff / fallback / last-good-cache checks passed");
