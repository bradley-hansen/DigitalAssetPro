// Mock-only checks for the $MISSION buy balance read (no network, no seed, never sends):  node tools/test-ton-balance.mjs
import assert from "node:assert";
import * as s from "../worker/dap-otp/tonswap.js";
import * as t from "../worker/dap-otp/ton.js";
const { TON_ADDRESS, MISSION_MASTER, BABYDOGE_TON_MASTER } = t;
const cfg = { maxTradeUsd: 25, maxDailyUsd: 50, slippagePct: 3 };
const W = { waits: [0, 0, 0], missionWaits: [0, 0] };
const res = (status, d) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => d || {} });

// a mock where each source can be failed independently
function mock({ tonapi = "ok", tc3 = "ok", tc2 = "ok", jet = "ok", tonBal = 5.195115394, failFirst = {} } = {}) {
  const calls = []; const n = {};
  const f = async (url) => {
    calls.push(url);
    const hit = (k, mode, okv) => { n[k] = (n[k] || 0) + 1; const m = typeof mode === "number" ? (n[k] <= mode ? 429 : "ok") : mode; return m === "ok" ? res(200, okv) : res(Number(m) || 429); };
    if (url.startsWith("https://api.exchange.coinbase.com/products/TON-USD")) return res(200, { price: "1.60" });
    if (url === `https://tonapi.io/v2/accounts/${TON_ADDRESS}`) return hit("tonapi", tonapi, { balance: String(Math.round(tonBal * 1e9)) });
    if (url.startsWith(`https://tonapi.io/v2/accounts/${TON_ADDRESS}/jettons/${MISSION_MASTER}`)) return hit("jet", jet, { balance: "1000000000000", jetton: { decimals: 9 } });
    if (url.includes("toncenter.com/api/v3/accountStates")) return hit("tc3", tc3, { accounts: [{ balance: String(Math.round(tonBal * 1e9)) }] });
    if (url.includes("toncenter.com/api/v2/getAddressBalance")) return hit("tc2", tc2, { ok: true, result: String(Math.round(tonBal * 1e9)) });
    if (url.includes("toncenter.com/api/v3/jetton/wallets")) { if (url.includes(BABYDOGE_TON_MASTER)) throw new Error("BabyDoge must not be read on the buy path"); return hit("tcj", "ok", { jetton_wallets: [{ balance: "1000000000000" }] }); }
    if (url.startsWith("https://api.ston.fi/v1/swap/simulate")) return res(200, { router_address: s.STON.router, pool_address: s.STON.pool, offer_jetton_wallet: s.STON.ptonWallet, ask_jetton_wallet: s.STON.askWallet, ask_units: "2000000000000000", min_ask_units: "1940000000000000", price_impact: "0.95", fee_units: "1", swap_rate: "1", gas_params: { forward_gas: "300000000", estimated_gas_consumption: "100000000" } });
    throw new Error("unmocked " + url);
  };
  f.calls = calls; f.n = n; return f;
}
const count = (f, re) => f.calls.filter((u) => re.test(u)).length;

// 1) normal: BabyDoge is never touched on the buy path
t.clearTonBalanceCache();
let f = mock();
let pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, f, W);
assert.ok(pr.ok, JSON.stringify(pr.problems)); assert.strictEqual(pr.plan.balances.ton, 5.195115394); assert.ok(!pr.plan.balances.cached);
assert.strictEqual(count(f, new RegExp(BABYDOGE_TON_MASTER)), 0);
// fetchTonBalances can skip BabyDoge too, and still reads it by default
f = mock(); await t.fetchTonBalances(TON_ADDRESS, async (u, i) => { if (u.includes(BABYDOGE_TON_MASTER)) throw new Error("no"); return f(u, i); }, { babydoge: false });

// 2) TonAPI rate limited every time -> toncenter v3; both -> toncenter v2
t.clearTonBalanceCache();
f = mock({ tonapi: "429" }); pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, f, W);
assert.ok(pr.ok); assert.strictEqual(pr.plan.balances.ton, 5.195115394);
f = mock({ tonapi: "429", tc3: "429" }); pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, f, W);
assert.ok(pr.ok); assert.strictEqual(count(f, /getAddressBalance/), 1);
// 3) everything fails on the first round, works on the second (backoff): still no problem
f = mock({ tonapi: 1, tc3: 1, tc2: 1 }); pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, f, W);
assert.ok(pr.ok, JSON.stringify(pr.problems)); assert.strictEqual(count(f, /tonapi\.io\/v2\/accounts\/[^/]+$/), 2);
// 4) never-used address (TonAPI 404) reads 0 -> insufficient_ton, not unavailable
f = mock({ tonapi: "404" }); pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, f, W);
assert.deepStrictEqual(pr.problems.map((p) => p.error), ["insufficient_ton"]); assert.strictEqual(pr.plan.balances.ton, 0);

// 5) all sources down for good: unavailable (no cache) -> problem; with a fresh cache and allowCached -> stands in, flagged
t.clearTonBalanceCache();
f = mock({ tonapi: "429", tc3: "429", tc2: "429" });
pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, f, { ...W, allowCached: true });
assert.deepStrictEqual(pr.problems.map((p) => p.error), ["ton_balance_unavailable"]);
t.rememberTonBalance(5.1951);
pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, f, { ...W, allowCached: true });
assert.ok(pr.ok, JSON.stringify(pr.problems)); assert.strictEqual(pr.plan.balances.cached, true); assert.strictEqual(pr.plan.balances.ton, 5.1951);
// the cache never stands in for execution/precheck/approval (allowCached off)
pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, f, W);
assert.deepStrictEqual(pr.problems.map((p) => p.error), ["ton_balance_unavailable"]);
// a cached balance never lets a buy through that the cached number can't cover
t.rememberTonBalance(3);
pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, f, { ...W, allowCached: true });
assert.deepStrictEqual(pr.problems.map((p) => p.error), ["insufficient_ton"]);
// too old -> not used
t.rememberTonBalance(9, Date.now() - 31000);
assert.strictEqual(t.recentTonBalance(), null);
pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, f, { ...W, allowCached: true });
assert.deepStrictEqual(pr.problems.map((p) => p.error), ["ton_balance_unavailable"]);
// a failed read never caches anything
t.clearTonBalanceCache(); await s.planTonBuy({}, cfg, { amount: 5 }, 0, f, W); assert.strictEqual(t.recentTonBalance(), null);

// 6) MISSION balance failing alone never blocks (TON read fine)
f = mock({ jet: "429" }); pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, f, W);
assert.ok(pr.ok); assert.ok(pr.plan.balances.mission != null);   // toncenter v3 jetton answers
console.log("ton balance tests ok");
