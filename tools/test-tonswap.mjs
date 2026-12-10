// Mock-only checks for worker/dap-otp/tonswap.js ($MISSION buy on STON.fi). No network (every fetch is mocked and unknown URLs throw), no real seed
// (the published @ton/crypto test vector), never sends a transaction:  node tools/test-tonswap.mjs
import assert from "node:assert";
import * as s from "../worker/dap-otp/tonswap.js";
import { pTON, DEX, WalletContractV5R1, mnemonicToPrivateKey, Cell, Address } from "../worker/dap-otp/ton-lite.js";
import { TON_ADDRESS, MISSION_MASTER } from "../worker/dap-otp/ton.js";
import { _setSleepForTests } from "../worker/dap-otp/ton.js";
_setSleepForTests(async () => {});   // ton.js backs off on 429/5xx for real in the Worker; never wait in a test

const TEST = "hospital stove relief fringe tongue always charge angry urge sentence again match nerve inquiry senior coconut label tumble carry category beauty bean road solution";
const cfg = { maxTradeUsd: 25, maxDailyUsd: 50, slippagePct: 3 };

// presence check never reads the value
const trap = {}; Object.defineProperty(trap, "TON_WALLET_MNEMONIC", { get() { throw new Error("value read!"); }, enumerable: true });
assert.strictEqual(s.tonKeyPresent(trap), true);
assert.strictEqual(s.tonKeyPresent({}), false);
assert.deepStrictEqual(s.tonBuyState({}).ready, false);
assert.match(s.tonBuyState({}).message, /TON key isn't added yet/);

// validation: MISSION buy only, dollars, caps
assert.strictEqual(s.validateTonBuyOrder({ symbol: "MISSION", amount: "5" }, cfg).order.kind, "stonfi");
assert.strictEqual(s.validateTonBuyOrder({ symbol: "MISSION", side: "sell", amount: "5" }, cfg).error, "invalid_side");
assert.strictEqual(s.validateTonBuyOrder({ symbol: "TON", amount: "5" }, cfg).error, "invalid_symbol");
assert.strictEqual(s.validateTonBuyOrder({ symbol: "MISSION", amount: "26" }, cfg).error, "exceeds_trade_cap");
assert.strictEqual(s.validateTonBuyOrder({ symbol: "MISSION", amount: "0.5" }, cfg).error, "amount_too_small");

// SDK constant matches ours
assert.strictEqual(BigInt(pTON.v2_1.create(s.STON.ptonMaster).gasConstants.tonTransfer), BigInt(s.PTON_TRANSFER_GAS * 1e9));

function mockFetch({ tonBal = 10, mission = 1000, ask = "2000000000000000", minAsk = "1940000000000000", impact = 0.95, router = s.STON.router, pool = s.STON.pool, state = "uninitialized" } = {}) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    const ok = (d) => ({ ok: true, status: 200, json: async () => d });
    if (url.startsWith("https://api.exchange.coinbase.com/products/TON-USD")) return ok({ price: "1.60" });
    if (url === `https://tonapi.io/v2/accounts/${TON_ADDRESS}`) return ok({ balance: String(Math.round(tonBal * 1e9)) });
    if (url.startsWith(`https://tonapi.io/v2/accounts/${TON_ADDRESS}/jettons/`)) return ok({ balance: String(BigInt(Math.round(mission)) * 10n ** 9n), jetton: { decimals: 9 } });
    if (url.startsWith("https://api.ston.fi/v1/swap/simulate")) {
      assert.strictEqual(init.method, "POST");
      return ok({ router_address: router, pool_address: pool, offer_jetton_wallet: s.STON.ptonWallet, ask_jetton_wallet: s.STON.askWallet, ask_units: ask, min_ask_units: minAsk, price_impact: String(impact), fee_units: "1", swap_rate: "1", gas_params: { forward_gas: "300000000", estimated_gas_consumption: "50000000" } });
    }
    if (url.startsWith("https://toncenter.com/api/v2/getAddressState")) return ok({ ok: true, result: state });
    if (url.startsWith("https://toncenter.com/api/v2/runGetMethod")) return ok({ ok: true, result: { stack: [["num", "0x7"]] } });
    if (url.startsWith("https://toncenter.com/api/v2/sendBocReturnHash")) return ok({ ok: true, result: { hash: "q83vEjRWeJA=" } });   // MOCK: nothing leaves this process
    throw new Error("unmocked " + url);
  };
  f.calls = calls; return f;
}

// plan: $5 at TON $1.60 = 3.125 TON offer; sends offer + 0.3 + 0.01; needs +0.05 reserve
let pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, mockFetch());
assert.ok(pr.ok, JSON.stringify(pr.problems));
assert.strictEqual(pr.plan.quote.offerNano, "3125000000");
assert.strictEqual(pr.plan.gasEstimate.sendTon, 3.435);
assert.strictEqual(pr.plan.gasEstimate.needTon, 3.485);
assert.strictEqual(pr.plan.quote.expectedMission, 2000000);
assert.strictEqual(pr.plan.quote.minMission, 1940000);
assert.ok(pr.plan.warnings[0].startsWith("Price impact 95.0%"));
assert.strictEqual(pr.plan.quote.worthAtSpotUsd, 0.25);
// caps + TON reserve
assert.deepStrictEqual((await s.planTonBuy({}, cfg, { amount: 20 }, 40, mockFetch({ tonBal: 50 }))).problems.map((p) => p.error), ["exceeds_daily_cap"]);
assert.deepStrictEqual((await s.planTonBuy({}, cfg, { amount: 5 }, 0, mockFetch({ tonBal: 3.48 }))).problems.map((p) => p.error), ["insufficient_ton"]);
// pins
await assert.rejects(s.planTonBuy({}, cfg, { amount: 5 }, 0, mockFetch({ router: "EQBfBWT7X2BHg9tXAxzhz2aKiNTU1tpt5NsiK0uSDW_YAJ67" })), /router_mismatch/);
await assert.rejects(s.planTonBuy({}, cfg, { amount: 5 }, 0, mockFetch({ pool: "EQC24ret2EVPuBF40PcmpnB_3Vsphgsz6T9FbeJgIEI8Pr1T" })), /pool_mismatch/);
// fresh quote > 2% worse
assert.strictEqual(s.compareTonQuote(pr.plan, { askUnits: "2050000000000000" }).length, 1);
assert.strictEqual(s.compareTonQuote(pr.plan, { askUnits: "2030000000000000" }).length, 0);

// swap message: to the router's pTON wallet, value = offer + forward gas + pTON fee
const tx = await s.swapMessage(pr.plan, 1);
assert.ok(tx.to.equals(Address.parse(s.STON.ptonWallet)));
assert.strictEqual(BigInt(tx.value), 3125000000n + 300000000n + 10000000n);

// signing: the test seed is NOT Bradley's wallet -> refused before anything is built
const testAddr = WalletContractV5R1.create({ workchain: 0, publicKey: (await mnemonicToPrivateKey(TEST.split(" "))).publicKey }).address.toString({ bounceable: false });
await assert.rejects(s.signSwap({ TON_WALLET_MNEMONIC: TEST }, tx, 0, true), /ton_key_mismatch/);
await assert.rejects(s.signSwap({ TON_WALLET_MNEMONIC: "a b c" }, tx, 0, true), /ton_key_invalid/);
await assert.rejects(s.signSwap({}, tx, 0, true), /ton_key_missing/);
const signed = await s.signSwap({ TON_WALLET_MNEMONIC: TEST }, tx, 0, true, testAddr);
assert.ok(Cell.fromBoc(Buffer.from(signed.boc, "base64")).length === 1);
assert.ok(!JSON.stringify(signed).includes("hospital"));

// execute with mocks
const kv = new Map();
const mkEnv = (withKey) => ({ ...(withKey ? { TON_WALLET_MNEMONIC: TEST } : {}), OTP_KV: { get: async (k) => kv.get(k) || null, put: async (k, v) => kv.set(k, v), delete: async (k) => kv.delete(k) } });
const saved = [];
const h = { saveOrder: async (_e, o) => saved.push(JSON.parse(JSON.stringify(o))), setStatus: (o, st, m) => { o.status = st; o.message = m; }, spentToday: () => 0,
  approvalStatus: async (_v, o) => (o.approval && o.approval.ok ? { valid: true } : { valid: false, reason: "none" }), markApprovalUsed: (o) => { o.approvalUsed = true; } };
const order = () => ({ id: "abcd1234", kind: "stonfi", symbol: "MISSION", side: "buy", amount: 5, amountType: "dollars", status: "awaiting_approval", stonfi: { createdQuote: s.snap(pr.plan) }, txs: [] });
// no key: stays off
let [res, st] = await s.executeTonBuy(mkEnv(false), cfg, order(), [], false, h, mockFetch());
assert.strictEqual(st, 409); assert.strictEqual(res.error, "ton_key_missing");
// website approval missing -> 403
[res, st] = await s.executeTonBuy(mkEnv(true), cfg, order(), [], true, h, mockFetch());
assert.strictEqual(st, 403);
// real pin (Bradley's address) with the test seed -> failed, nothing sent
let f = mockFetch(); let o = order();
[res, st] = await s.executeTonBuy(mkEnv(true), cfg, o, [], false, h, f);
assert.strictEqual(st, 502); assert.match(res.message, /ton_key_mismatch/); assert.ok(!f.calls.some((c) => c.url.includes("sendBoc")));
// worse fresh quote -> rejected, nothing sent
f = mockFetch({ ask: "1900000000000000" }); o = order();
[res, st] = await s.executeTonBuy(mkEnv(true), cfg, o, [], false, h, f, testAddr);
assert.strictEqual(res.error, "precheck_failed"); assert.strictEqual(o.status, "rejected"); assert.ok(!f.calls.some((c) => c.url.includes("sendBoc")));
// approved in chat, matching (test) key -> signed and handed to the MOCK sendBoc; idempotent afterwards
f = mockFetch(); o = order();
[res, st] = await s.executeTonBuy(mkEnv(true), cfg, o, [], false, h, f, testAddr);
assert.strictEqual(st, 200, JSON.stringify(res)); assert.strictEqual(o.status, "submitted"); assert.ok(o.approvalUsed);
assert.strictEqual(f.calls.filter((c) => c.url.includes("sendBoc")).length, 1);
{ const boc = JSON.parse(f.calls.find((c) => c.url.includes("sendBoc")).init.body).boc;   // the tx link is the signed message's own hash
  assert.strictEqual(o.txs[0].url, "https://tonviewer.com/transaction/" + Cell.fromBase64(boc).hash().toString("hex")); }
assert.ok(!JSON.stringify(saved).includes("hospital"));
[res, st] = await s.executeTonBuy(mkEnv(true), cfg, o, [], false, h, f, testAddr);
assert.ok(res.idempotent); assert.strictEqual(f.calls.filter((c) => c.url.includes("sendBoc")).length, 1);
assert.strictEqual(kv.size, 0, "exec lock released");
// settle: MISSION arrived
o.stonfi.missionBefore = 1000;
await s.settleTonBuy(o, h, mkEnv(true), mockFetch({ mission: 1000 + 1950000 }));
assert.strictEqual(o.status, "confirmed");
console.log("tonswap tests ok");
// settle never confirms without a known before-balance
const o2 = { status: "submitted", executedAt: new Date().toISOString(), quote: { minAskUnits: "1" }, stonfi: { missionBefore: null } };
await s.settleTonBuy(o2, h, mkEnv(true), mockFetch({ mission: 5e9 }));
assert.strictEqual(o2.status, "submitted");
console.log("settle guard ok");

// ---- rate limits before broadcast: retried, never fail the order, never retry the broadcast ----
s.retry.sleep = async () => {};                       // no real waiting in tests
const flaky = (base, rules) => {                      // rules: [{match, status, times (default always)}] -> that status instead of the mock answer
  const f = async (url, init) => {
    const r = rules.find((x) => url.includes(x.match) && (x.times == null || x.hit < x.times));
    if (r) { r.hit = (r.hit || 0) + 1; f.calls.push({ url, init }); return { ok: false, status: r.status, headers: { get: () => null }, json: async () => ({}) }; }
    return base(url, init);
  };
  rules.forEach((x) => { x.hit = 0; });
  f.calls = []; const orig = base; f.base = orig;
  const fwd = f; return new Proxy(fwd, { get: (t, k) => (k === "calls" ? [...t.calls, ...orig.calls] : t[k]) });
};
const count = (f, m) => f.calls.filter((c) => c.url.includes(m)).length;
const awaitingOrder = () => ({ ...order(), approval: { ok: true, usedAt: null } });
// 1) the quote read survives two 429s
let fb = mockFetch();
let ff = flaky(fb, [{ match: "api.ston.fi", status: 429, times: 2 }]);
pr = await s.planTonBuy({}, cfg, { amount: 5 }, 0, ff);
assert.ok(pr.ok); assert.strictEqual(count(ff, "api.ston.fi"), 3);
// a 5xx is retried too, a 400 is not
ff = flaky(mockFetch(), [{ match: "api.ston.fi", status: 503, times: 1 }]); assert.ok((await s.planTonBuy({}, cfg, { amount: 5 }, 0, ff)).ok);
ff = flaky(mockFetch(), [{ match: "api.ston.fi", status: 400 }]);
await assert.rejects(s.planTonBuy({}, cfg, { amount: 5 }, 0, ff), /http_400/); assert.strictEqual(count(ff, "api.ston.fi"), 1);
// 2) the simulate read keeps returning 429: order NOT failed, approval intact, nothing signed or sent, lock released, retryable message
kv.clear(); saved.length = 0;
ff = flaky(mockFetch(), [{ match: "api.ston.fi", status: 429 }]); o = awaitingOrder();
[res, st] = await s.executeTonBuy(mkEnv(true), cfg, o, [], true, h, ff, testAddr);
assert.strictEqual(st, 503); assert.strictEqual(res.error, "temporarily_unavailable"); assert.ok(res.retryable);
assert.strictEqual(o.status, "awaiting_approval"); assert.strictEqual(o.approval.usedAt, null); assert.ok(!o.approvalUsed);
assert.match(o.message, /STON\.fi quote service.*429.*Nothing was sent/); assert.strictEqual(o.execution.attempts, 1); assert.strictEqual(count(ff, "sendBoc"), 0);
assert.strictEqual(count(ff, "api.ston.fi"), 5); assert.strictEqual(kv.size, 0); assert.strictEqual(saved.length, 1);
// ...and the same call again, once the service answers, goes through exactly once
f = mockFetch();
[res, st] = await s.executeTonBuy(mkEnv(true), cfg, o, [], true, h, f, testAddr);
assert.strictEqual(st, 200, JSON.stringify(res)); assert.strictEqual(o.status, "submitted"); assert.strictEqual(count(f, "sendBoc"), 1); assert.ok(o.approvalUsed);
// 3) toncenter wallet-status 429s forever, TonAPI answers: still signs and sends once
kv.clear();
fb = mockFetch(); const baseWithTonapi = async (url, init) => url.startsWith("https://tonapi.io/v2/wallet/") ? { ok: true, status: 200, json: async () => ({ seqno: 0 }) } : fb(url, init);
baseWithTonapi.calls = fb.calls;
ff = flaky(baseWithTonapi, [{ match: "toncenter.com/api/v2/getAddressState", status: 429 }]); o = awaitingOrder();
[res, st] = await s.executeTonBuy(mkEnv(true), cfg, o, [], true, h, ff, testAddr);
assert.strictEqual(st, 200, JSON.stringify(res)); assert.strictEqual(count(ff, "getAddressState"), 5); assert.strictEqual(count(ff, "sendBoc"), 1);
// 4) wallet-state rate limited on both sources for good (a custom fetch that fails every wallet-status read)
kv.clear(); fb = mockFetch();
const walletDown = async (url, init) => /toncenter\.com\/api\/v2\/(getAddressState|runGetMethod)|tonapi\.io\/v2\/wallet\//.test(url) ? { ok: false, status: 429, headers: { get: () => null }, json: async () => ({}) } : (url === `https://tonapi.io/v2/accounts/${TON_ADDRESS}` && fb.__n++ >= 1 ? { ok: false, status: 429, headers: { get: () => null }, json: async () => ({}) } : fb(url, init));
fb.__n = 0; walletDown.calls = fb.calls; o = awaitingOrder();
[res, st] = await s.executeTonBuy(mkEnv(true), cfg, o, [], true, h, walletDown, testAddr);
assert.strictEqual(st, 503, JSON.stringify(res)); assert.strictEqual(o.status, "awaiting_approval"); assert.strictEqual(o.approval.usedAt, null); assert.ok(!o.approvalUsed);
assert.strictEqual(count(walletDown, "sendBoc"), 0); assert.match(o.message, /rate limited \(HTTP 429\)/); assert.strictEqual(kv.size, 0);
// 5) a 429 on the broadcast when the chain can't be read (no transaction-list mock here): never re-sent, never failed; the order is "checking"
//    (the full broadcast fallback is covered in tools/test-ton-broadcast.mjs)
kv.clear(); o = awaitingOrder();
ff = flaky(mockFetch(), [{ match: "sendBocReturnHash", status: 429 }]);
[res, st] = await s.executeTonBuy(mkEnv(true), cfg, o, [], true, h, ff, testAddr);
// (the wallet here is uninitialized, so a state read alone proves nothing went out: Orbs gets the same message (also 429 here), then TonAPI, which has no mock
//  = network error = ambiguous -> never resent, "checking")
assert.strictEqual(st, 202, JSON.stringify(res)); assert.strictEqual(count(ff, "toncenter.com/api/v2/sendBocReturnHash"), 1); assert.strictEqual(count(ff, "ton.access.orbs.network/1/mainnet/toncenter-api-v2/sendBocReturnHash"), 1); assert.strictEqual(count(ff, "blockchain/message"), 1);
assert.ok(o.approvalUsed); assert.strictEqual(o.status, "checking"); assert.match(o.message, /NOT being sent again/);
// executing twice at once: the lock refuses the second
kv.set("wallet:exec:abcd1234", "1"); o = awaitingOrder();
[res, st] = await s.executeTonBuy(mkEnv(true), cfg, o, [], true, h, mockFetch(), testAddr);
assert.strictEqual(res.error, "in_progress"); kv.clear();
// 6) only a balance read missing -> deferred (not "rejected")
o = awaitingOrder();
const noBal = async (url, init) => /tonapi\.io|toncenter\.com\/api\/v3|getAddressBalance/.test(url) && !url.includes("/seqno") ? { ok: false, status: 503, headers: { get: () => null }, json: async () => ({}) } : fb(url, init);
noBal.calls = fb.calls;
[res, st] = await s.executeTonBuy(mkEnv(true), cfg, o, [], true, h, noBal, testAddr);
assert.strictEqual(st, 503); assert.strictEqual(o.status, "awaiting_approval"); assert.match(o.message, /balance service/);
console.log("rate-limit retry tests ok");

// ---- automatic retry of a deferred, website-approved buy (mocks only) ----
{
  const { orderHash } = await import("../worker/dap-otp/approval-core.js");
  const { GeminiGuard } = await import("../worker/dap-otp/guard.js");
  const mkOrder = async (minsLeft = 14) => {
    const o = { id: "wo_auto1234", kind: "stonfi", symbol: "MISSION", side: "buy", chain: "ton", amount: 5, amountType: "dollars", status: "awaiting_approval", source: "dashboard", stonfi: { createdQuote: s.snap(pr.plan) }, txs: [] };
    o.approval = { approvedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + minsLeft * 60000).toISOString(), method: "2fa", factor: "totp", by: "u", usedAt: null };
    o.approval.hash = await orderHash("wallet", o);
    return o;
  };
  const sched = []; let store = null;
  const mkH = (o) => ({ saveOrder: async (_e, x) => { store = JSON.parse(JSON.stringify(x)); }, setStatus: (x, st, m) => { x.status = st; x.message = m; }, spentToday: () => 0,
    approvalStatus: (await_ => async (v, x, now = Date.now()) => { const a = x.approval; if (!a) return { valid: false, reason: "none" }; if (a.usedAt) return { valid: false, reason: "used" }; if (now >= Date.parse(a.expiresAt)) return { valid: false, reason: "expired" }; return { valid: true }; })(0),
    markApprovalUsed: (x) => { x.approval.usedAt = new Date().toISOString(); },
    scheduleRetry: async (_x, at, kind) => { sched.push({ at, kind }); return true; } });
  const down = () => flaky(mockFetch(), [{ match: "api.ston.fi", status: 429 }]);
  const listOf = (o) => ({ loadConfig: async () => cfg, loadList: async () => [o] });
  const envOf = (o) => mkEnv(true);

  // a) first (chat-less, website-approved) execute defers and schedules the first retry ~20s out; a chat-approved one does not schedule
  kv.clear(); sched.length = 0;
  let o1 = await mkOrder(); let h1 = mkH(o1);
  let t0 = Date.now();
  [res, st] = await s.executeTonBuy(envOf(), cfg, o1, [], true, h1, down(), testAddr);
  assert.strictEqual(st, 503); assert.ok(res.autoRetry); assert.strictEqual(sched.length, 1); assert.strictEqual(sched[0].kind, "retry");
  assert.ok(sched[0].at - t0 >= 19000 && sched[0].at - t0 < 40000);
  assert.match(o1.message, /retrying automatically/); assert.strictEqual(o1.status, "awaiting_approval"); assert.strictEqual(o1.approval.usedAt, null);
  sched.length = 0; kv.clear();
  let oc = await mkOrder(); [res, st] = await s.executeTonBuy(envOf(), cfg, oc, [], false, mkH(oc), down(), testAddr);
  assert.strictEqual(st, 503); assert.ok(!res.autoRetry); assert.strictEqual(sched.length, 0); assert.match(oc.message, /will be retried/);

  // b) alarm runs while the service stays down: 4 retries (60s, 2min, 4min delays after the first), then the expiry alarm; never a send
  kv.clear(); sched.length = 0; store = null;
  let o = await mkOrder(); let h2 = mkH(o); let fdown = down();
  await s.executeTonBuy(envOf(), cfg, o, [], true, h2, fdown, testAddr);
  const delays = [sched.pop()];
  for (let run = 1; run <= 6; run++) {
    const last = delays[delays.length - 1]; if (last.kind === "expire") break;
    sched.length = 0; o = JSON.parse(JSON.stringify(store));
    const r = await s.runTonRetry(envOf(), o.id, last.kind, run, { ...listOf(o), helpers: mkH(o), fetchImpl: fdown });
    assert.strictEqual(r.reason, "deferred_again"); delays.push(sched.pop());
  }
  assert.deepStrictEqual(delays.map((d) => d.kind), ["retry", "retry", "retry", "retry", "expire"]);
  assert.strictEqual(store.execution.autoRetries, 4); assert.ok(delays[4].at >= Date.parse(store.approval.expiresAt) + 1900);
  assert.ok(delays[4].at > delays[3].at); assert.strictEqual(count(fdown, "sendBoc"), 0); assert.strictEqual(store.approval.usedAt, null); assert.strictEqual(store.status, "awaiting_approval");
  // the expiry alarm firing early just re-arms; once the approval has really expired the order is marked, nothing sent
  sched.length = 0; o = JSON.parse(JSON.stringify(store));
  let r = await s.runTonRetry(envOf(), o.id, "expire", 6, { ...listOf(o), helpers: mkH(o), fetchImpl: fdown });
  assert.strictEqual(r.reason, "not_expired_yet"); assert.strictEqual(sched[0].kind, "expire");
  o.approval.expiresAt = new Date(Date.now() - 1000).toISOString();
  r = await s.runTonRetry(envOf(), o.id, "expire", 7, { ...listOf(o), helpers: mkH(o), fetchImpl: fdown });
  assert.strictEqual(r.reason, "expired"); assert.strictEqual(store.status, "failed"); assert.strictEqual(store.message, s.EXPIRED_MESSAGE);
  assert.match(store.message, /Didn't go through.*Nothing was sent.*Request the buy again/); assert.strictEqual(store.execution.final, "expired"); assert.strictEqual(store.approval.usedAt, null); assert.strictEqual(count(fdown, "sendBoc"), 0);

  // c) the service recovers on a retry: sent exactly once, approval used; a later alarm does nothing
  kv.clear(); sched.length = 0; o = await mkOrder(); await s.executeTonBuy(envOf(), cfg, o, [], true, mkH(o), down(), testAddr);
  const good = mockFetch();
  // recovery with the matching test address (signing needs the test seed's own address): a retry that finds the services back sends exactly once
  o = await mkOrder(); await s.executeTonBuy(envOf(), cfg, o, [], true, mkH(o), down(), testAddr);
  o = JSON.parse(JSON.stringify(store)); const g2 = mockFetch(); const hh = mkH(o);
  r = await s.runTonRetry(envOf(), o.id, "retry", 1, { ...listOf(o), helpers: hh, fetchImpl: g2, expectAddress: testAddr });
  assert.strictEqual(r.status, 200); assert.strictEqual(count(g2, "sendBoc"), 1); assert.ok(o.approval.usedAt); assert.strictEqual(o.status, "submitted");
  const after = JSON.parse(JSON.stringify(store));
  r = await s.runTonRetry(envOf(), after.id, "retry", 2, { ...listOf(after), helpers: mkH(after), fetchImpl: g2 });
  assert.strictEqual(r.reason, "not_pending"); assert.strictEqual(count(g2, "sendBoc"), 1);

  // d) stops quietly when the approval was revoked / used, when it is not a pending MISSION order, and at the run cap
  o = await mkOrder(); delete o.approval;
  assert.strictEqual((await s.runTonRetry(envOf(), o.id, "retry", 1, { ...listOf(o), helpers: mkH(o), fetchImpl: down() })).reason, "no_unused_approval");
  o = await mkOrder(); o.status = "canceled";
  assert.strictEqual((await s.runTonRetry(envOf(), o.id, "retry", 1, { ...listOf(o), helpers: mkH(o), fetchImpl: down() })).reason, "not_pending");
  o = await mkOrder();
  assert.strictEqual((await s.runTonRetry(envOf(), o.id, "retry", s.RETRY_RUNS_CAP, { ...listOf(o), helpers: mkH(o), fetchImpl: down() })).reason, "run_cap");
  o = await mkOrder(); o.amount = 6;   // order changed after approval -> hash mismatch: never retried
  o.approval.expiresAt = o.approval.expiresAt;
  const hchg = mkH(o); hchg.approvalStatus = async (v, x) => (x.approval.hash === (await orderHash(v, x)) ? { valid: true } : { valid: false, reason: "changed" });
  assert.strictEqual((await s.runTonRetry(envOf(), o.id, "retry", 1, { ...listOf(o), helpers: hchg, fetchImpl: down() })).reason, "changed");
  // another execution holds the lock: wait 15s, no state written
  kv.set("wallet:exec:wo_auto1234", "1"); sched.length = 0; store = null; o = await mkOrder();
  r = await s.runTonRetry(envOf(), o.id, "retry", 1, { ...listOf(o), helpers: mkH(o), fetchImpl: good });
  assert.strictEqual(r.reason, "in_progress"); assert.strictEqual(sched[0].kind, "retry"); assert.strictEqual(store, null); kv.clear();

  // e) cap arithmetic: late in the approval window there is no retry left, only the expiry alarm
  assert.strictEqual(s.nextRetry({ approval: { usedAt: null, expiresAt: new Date(Date.now() + 10000).toISOString() } }).kind, "expire");
  assert.strictEqual(s.nextRetry({ approval: { usedAt: "x", expiresAt: new Date(Date.now() + 600000).toISOString() } }), null);
  assert.strictEqual(s.nextRetry({ execution: { autoRetries: 4 }, approval: { usedAt: null, expiresAt: new Date(Date.now() + 600000).toISOString() } }).kind, "expire");

  // f) the Durable Object: schedule op sets one alarm (bad jobs refused); alarm() consumes the job, runs the retry on the stored order, re-arms
  const mem = new Map(); let alarmAt = null;
  const state = { storage: { get: async (k) => mem.get(k), put: async (k, v) => { mem.set(k, v); }, delete: async (k) => { mem.delete(k); }, setAlarm: async (t) => { alarmAt = t; } } };
  const kv2 = new Map();
  const env2 = { OTP_KV: { get: async (k) => kv2.get(k) || null, put: async (k, v) => kv2.set(k, v), delete: async (k) => kv2.delete(k) }, TON_WALLET_MNEMONIC: TEST };
  const dobj = new GeminiGuard(state, env2);
  const post = (b) => dobj.fetch(new Request("https://guard/x", { method: "POST", body: JSON.stringify(b) }));
  assert.strictEqual((await post({ op: "ton_retry_schedule", orderId: "bad id", at: Date.now() + 1000, kind: "retry" })).status, 400);
  assert.strictEqual((await post({ op: "ton_retry_schedule", orderId: "wo_auto1234", at: Date.now() + 3 * 3600000, kind: "retry" })).status, 400);
  assert.strictEqual((await post({ op: "ton_retry_schedule", orderId: "wo_auto1234", at: Date.now() + 20000, kind: "sell" })).status, 400);
  assert.strictEqual(alarmAt, null);
  assert.strictEqual((await post({ op: "ton_retry_schedule", orderId: "wo_auto1234", at: Date.now() + 20000, kind: "retry" })).status, 200);
  assert.ok(alarmAt > Date.now() + 15000);
  const real = globalThis.fetch; const downAll = flaky(mockFetch(), [{ match: "api.ston.fi", status: 429 }]);
  globalThis.fetch = downAll;
  try {
    o = await mkOrder(); o.id = "wo_auto1234"; o.approval.hash = await orderHash("wallet", o);
    const keyName = "wallet:orders"; kv2.set(keyName, JSON.stringify([o]));
    alarmAt = null; await dobj.alarm();
    assert.ok(alarmAt > Date.now() + 40000, "re-armed for the next retry (~60s)");
    const stored = JSON.parse(kv2.get(keyName))[0];
    assert.strictEqual(stored.status, "awaiting_approval"); assert.strictEqual(stored.execution.autoRetries, 1); assert.strictEqual(stored.approval.usedAt, null);
    assert.strictEqual(mem.get("tonRetry").kind, "retry"); assert.strictEqual(mem.get("tonRetryRuns"), 1);
    // approval expired by the time the alarm fires -> marked, no re-arm
    stored.approval.expiresAt = new Date(Date.now() - 5000).toISOString(); kv2.set(keyName, JSON.stringify([stored]));
    mem.set("tonRetry", { orderId: "wo_auto1234", kind: "expire", at: Date.now() }); alarmAt = null; await dobj.alarm();
    const fin = JSON.parse(kv2.get(keyName))[0];
    assert.strictEqual(fin.status, "failed"); assert.strictEqual(fin.message, s.EXPIRED_MESSAGE); assert.strictEqual(alarmAt, null); assert.ok(!mem.has("tonRetry"));
    assert.strictEqual(count(downAll, "sendBoc"), 0);
    await dobj.alarm();   // no job: nothing happens, never throws
  } finally { globalThis.fetch = real; }
  console.log("auto-retry tests ok");
}
