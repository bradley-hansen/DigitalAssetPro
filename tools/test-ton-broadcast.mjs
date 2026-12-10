// Mock-only checks for the $MISSION buy broadcast (worker/dap-otp/tonswap.js): toncenter refusal -> chain check -> TonAPI fallback, ambiguous answers never
// resent, signed-but-refused orders retried with the SAME pinned seqno, never a second send. No network: every fetch is mocked (unknown URLs throw), the
// seed is the published @ton/crypto test vector, nothing is ever broadcast:  node tools/test-ton-broadcast.mjs
import assert from "node:assert";
import * as s from "../worker/dap-otp/tonswap.js";
import { WalletContractV5R1, mnemonicToPrivateKey, Cell } from "../worker/dap-otp/ton-lite.js";
import { TON_ADDRESS, _setSleepForTests } from "../worker/dap-otp/ton.js";
import { approvalStatus, markApprovalUsed, orderHash } from "../worker/dap-otp/approval-core.js";
_setSleepForTests(async () => {});
const slept = []; s.retry.sleep = async (ms) => { slept.push(ms); };

const TEST = "hospital stove relief fringe tongue always charge angry urge sentence again match nerve inquiry senior coconut label tumble carry category beauty bean road solution";
const kp = await mnemonicToPrivateKey(TEST.split(" "));
const testAddr = WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey }).address.toString({ bounceable: false });
const cfg = { maxTradeUsd: 25, maxDailyUsd: 50, slippagePct: 3 };

// seqno + valid-until straight out of a signed external message (no StateInit: the mock wallet is active)
function signedFields(boc) {
  const sl = Cell.fromBase64(boc).beginParse();
  assert.strictEqual(sl.loadUint(2), 2); assert.strictEqual(sl.loadUint(2), 0); sl.loadAddress(); sl.loadCoins();
  assert.strictEqual(sl.loadBit(), false, "no StateInit");
  const b = sl.loadBit() ? sl.loadRef().beginParse() : sl;
  assert.strictEqual(b.loadUint(32), 0x7369676e);   // "sign" (external auth)
  b.loadUint(32);                                     // wallet id
  const validUntil = b.loadUint(32), seqno = b.loadUint(32);
  return { validUntil, seqno };
}

// A tiny chain + services simulator. bcast: per route, a queue of answers: "ok" | <http status> | "timeout" | "network". "ok" APPLIES the message
// on chain only if its seqno matches (as the real wallet does), so a second message with the same seqno can never move anything.
function sim({ seqno = 7, state = "active", toncenter = [], tonapi = [], orbs = [], toncenter3 = [], txsDown = false, stateDown = false, down = [] } = {}) {
  const c = { seqno, state, txs: [{ utime: Math.floor(Date.now() / 1000) - 3600, out_msgs: [], in_msg: { msg_type: "int_msg" } }], applied: [], posts: [], calls: [] };
  const q = { toncenter: [...toncenter], tonapi: [...tonapi], orbs: [...orbs], toncenter3: [...toncenter3] };
  const isDown = (u) => down.some((d) => u.startsWith(d));
  const ok = (d) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => d });
  const bad = (st) => ({ ok: false, status: st, headers: { get: () => null }, json: async () => ({}) });
  const f = async (url, init) => {
    c.calls.push(url);
    if (isDown(url)) return bad(429);
    const ORBS = "https://ton.access.orbs.network/1/mainnet/toncenter-api-v2";
    if (url.startsWith(ORBS + "/getAddressState")) return stateDown ? bad(429) : ok({ ok: true, result: c.state });
    if (url.startsWith(ORBS + "/runGetMethod")) return stateDown ? bad(429) : ok({ ok: true, result: { exit_code: 0, stack: [["num", "0x" + c.seqno.toString(16)]] } });
    if (url.startsWith(ORBS + "/getTransactions")) return txsDown ? bad(429) : ok({ ok: true, result: c.txs.map((t) => ({ utime: t.utime, out_msgs: t.out_msgs, in_msg: { source: t.in_msg.msg_type === "ext_in_msg" ? "" : "EQx" } })) });
    if (url.startsWith("https://toncenter.com/api/v3/walletInformation")) return stateDown ? bad(429) : ok(c.state === "active" ? { status: "active", seqno: c.seqno } : { status: "uninit" });
    if (url.startsWith("https://api.exchange.coinbase.com/products/TON-USD")) return ok({ price: "1.60" });
    if (url.startsWith(`https://tonapi.io/v2/accounts/${TON_ADDRESS}/jettons/`)) return ok({ balance: "1000000000000", jetton: { decimals: 9 } });
    if (url === `https://tonapi.io/v2/accounts/${TON_ADDRESS}`) return stateDown ? bad(429) : ok({ balance: "10000000000", status: c.state === "active" ? "active" : "uninit" });
    if (url === `https://tonapi.io/v2/wallet/${TON_ADDRESS}/seqno`) return stateDown ? bad(429) : ok({ seqno: c.seqno });
    if (url.startsWith("https://toncenter.com/api/v2/getAddressState")) return stateDown ? bad(429) : ok({ ok: true, result: c.state });
    if (url.startsWith("https://toncenter.com/api/v2/runGetMethod")) return stateDown ? bad(429) : ok({ ok: true, result: { stack: [["num", "0x" + c.seqno.toString(16)]] } });
    if (url.startsWith(`https://tonapi.io/v2/blockchain/accounts/${TON_ADDRESS}/transactions`)) return txsDown ? bad(429) : ok({ transactions: c.txs });
    if (url.startsWith("https://toncenter.com/api/v3/transactions")) return txsDown ? bad(429) : ok({ transactions: c.txs.map((t) => ({ now: t.utime, out_msgs: t.out_msgs, in_msg: { source: t.in_msg.msg_type === "ext_in_msg" ? null : "EQx" } })) });
    if (url.startsWith("https://api.ston.fi/v1/swap/simulate")) return ok({ router_address: s.STON.router, pool_address: s.STON.pool, offer_jetton_wallet: s.STON.ptonWallet, ask_jetton_wallet: s.STON.askWallet, ask_units: "2000000000000000", min_ask_units: "1940000000000000", price_impact: "0.95", fee_units: "1", swap_rate: "1", gas_params: { forward_gas: "300000000", estimated_gas_consumption: "50000000" } });
    const route = url === "https://toncenter.com/api/v2/sendBocReturnHash" ? "toncenter" : url === "https://tonapi.io/v2/blockchain/message" ? "tonapi"
      : url === "https://ton.access.orbs.network/1/mainnet/toncenter-api-v2/sendBocReturnHash" ? "orbs" : url === "https://toncenter.com/api/v3/message" ? "toncenter3" : null;
    if (route) {
      assert.strictEqual(init.method, "POST");
      const boc = JSON.parse(init.body).boc;
      const a = q[route].length ? q[route].shift() : "ok";
      c.posts.push({ route, boc, answer: a });
      if (a === "timeout") { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }
      if (a === "network") throw new TypeError("fetch failed");
      if (a === "ok" || a === "ok-lost") {   // "ok-lost": the node took it and it lands, but the answer never reaches us (used via 500/timeout below)
        const fx = signedFields(boc);
        if (fx.seqno === c.seqno && fx.validUntil >= Math.floor(Date.now() / 1000)) { c.applied.push(boc); c.seqno++; c.txs.unshift({ utime: Math.floor(Date.now() / 1000), out_msgs: [{}], in_msg: { msg_type: "ext_in_msg" } }); }
        return route === "toncenter" || route === "orbs" ? ok({ ok: true, result: { hash: "x" } }) : route === "toncenter3" ? ok({ message_hash: "x" }) : { ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new SyntaxError("empty"); } };
      }
      if (a === "applied-then-500") { const fx = signedFields(boc); if (fx.seqno === c.seqno) { c.applied.push(boc); c.seqno++; c.txs.unshift({ utime: Math.floor(Date.now() / 1000), out_msgs: [{}], in_msg: { msg_type: "ext_in_msg" } }); } return bad(500); }
      return bad(a);
    }
    throw new Error("unmocked " + url);
  };
  f.c = c; f.q = q; return f;
}

const ALL429 = () => ({ toncenter: [429, 429], tonapi: [429, 429], orbs: [429, 429], toncenter3: [429] });
const kv = new Map();
const env = { TON_WALLET_MNEMONIC: TEST, OTP_KV: { get: async (k) => kv.get(k) || null, put: async (k, v) => kv.set(k, v), delete: async (k) => kv.delete(k) } };
const sched = [];
const store = new Map();
const mkH = () => ({ saveOrder: async (_e, o) => store.set(o.id, JSON.parse(JSON.stringify(o))),
  setStatus: (o, st, m) => { o.status = st; if (m != null) o.message = m; o.history = [...(o.history || []), { status: st }]; }, spentToday: () => 0,
  approvalStatus, markApprovalUsed, scheduleRetry: async (o, at, kind) => { sched.push({ id: o.id, at, kind }); return true; } });
let n = 0;
async function webOrder(extra = {}) {
  const o = { id: "wo_test" + (++n), kind: "stonfi", symbol: "MISSION", side: "buy", chain: "ton", amount: 3, amountType: "dollars", status: "awaiting_approval", txs: [], stonfi: {}, ...extra };
  o.approval = { method: "2fa", approvedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 15 * 60000).toISOString(), hash: await orderHash("wallet", o), usedAt: null };
  return o;
}
const deps = (o, f, now) => ({ loadList: async () => [o], loadConfig: async () => cfg, helpers: mkH(), fetchImpl: f, expectAddress: testAddr, ...(now ? { now: () => now } : {}) });
const accepted = (f) => f.c.posts.filter((p) => p.answer === "ok").length;

// A) toncenter 429 -> chain checked (seqno unchanged, no outgoing tx) -> TonAPI takes the SAME signed message -> sent once
let f = sim({ toncenter: [429], orbs: [429] }); let o = await webOrder();
let [res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(st, 200, JSON.stringify(res)); assert.strictEqual(o.status, "submitted");
assert.deepStrictEqual(f.c.posts.map((p) => [p.route, p.answer]), [["toncenter", 429], ["orbs", 429], ["tonapi", "ok"]]);
assert.strictEqual(f.c.posts[0].boc, f.c.posts[2].boc, "fallback re-offers the same signed message, never a new one");
const iTc = f.c.calls.indexOf("https://toncenter.com/api/v2/sendBocReturnHash"), iApi = f.c.calls.indexOf("https://tonapi.io/v2/blockchain/message");
assert.ok(f.c.calls.slice(iTc, iApi).some((u) => u.includes("/seqno")) && f.c.calls.slice(iTc, iApi).some((u) => u.includes("/transactions")), "chain checked between the two routes");
assert.strictEqual(f.c.applied.length, 1); assert.strictEqual(f.c.seqno, 8);
assert.ok(o.approval.usedAt); assert.strictEqual(o.txs.length, 1); assert.strictEqual(o.txs[0].url, "https://tonviewer.com/transaction/" + Cell.fromBase64(f.c.posts[0].boc).hash().toString("hex"));
assert.ok(slept.includes(1000) && slept.includes(1500), "spaced before each fallback");
assert.strictEqual(kv.size, 0);
// executing it again: idempotent, nothing posted
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.ok(res.idempotent); assert.strictEqual(f.c.posts.length, 3);
console.log("A fallback after 429 ok");

// A2) 503 refusal on toncenter, toncenter answers on the 3rd route after TonAPI also refuses
f = sim({ toncenter: [503, "ok"], tonapi: [429], orbs: [429, 429], toncenter3: [429] }); o = await webOrder();
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(st, 200); assert.deepStrictEqual(f.c.posts.map((p) => p.route), ["toncenter", "orbs", "tonapi", "toncenter3", "orbs", "toncenter"]); assert.strictEqual(f.c.applied.length, 1);
assert.ok(new Set(f.c.posts.map((p) => p.boc)).size === 1);
console.log("A2 spaced toncenter retry ok");

// B) every route refused, chain unchanged -> NOT failed: back to "approved" with the pinned seqno, retry scheduled, plain message; approval used
sched.length = 0; f = sim(ALL429()); o = await webOrder();
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(st, 503, JSON.stringify(res)); assert.strictEqual(res.error, "temporarily_unavailable"); assert.ok(res.autoRetry);
assert.strictEqual(o.status, "approved"); assert.strictEqual(f.c.posts.length, 7); assert.strictEqual(f.c.applied.length, 0);
assert.strictEqual(o.execution.unsent.seqno, 7); assert.ok(o.approval.usedAt); assert.ok(s.isResumable(o));
assert.match(o.message, /didn't accept the buy, so nothing was sent and no TON moved.*retrying automatically/); assert.ok(!/http_429/.test(o.message));
assert.strictEqual(sched.length, 1); assert.strictEqual(sched[0].kind, "retry");
// the Durable Object retry picks it up although the approval is used, re-signs with the SAME seqno and sends once
const firstBoc = f.c.posts[0].boc;
let r = await s.runTonRetry(env, o.id, "retry", 1, deps(o, f));
assert.strictEqual(r.status, 200, JSON.stringify(r)); assert.strictEqual(o.status, "submitted"); assert.strictEqual(f.c.applied.length, 1);
const lastPost = f.c.posts[f.c.posts.length - 1];
assert.strictEqual(signedFields(lastPost.boc).seqno, 7); assert.strictEqual(signedFields(firstBoc).seqno, 7);
assert.strictEqual(o.execution.unsent, null);
// another alarm afterwards does nothing
const posts = f.c.posts.length;
r = await s.runTonRetry(env, o.id, "retry", 2, deps(o, f));
assert.strictEqual(r.reason, "not_pending"); assert.strictEqual(f.c.posts.length, posts);
// even replaying every message ever signed for this order can't move anything twice (same seqno)
for (const p of [...f.c.posts]) { f.q.toncenter.push("ok"); await f("https://toncenter.com/api/v2/sendBocReturnHash", { method: "POST", body: JSON.stringify({ boc: p.boc }) }); }
assert.strictEqual(f.c.applied.length, 1, "single send");
console.log("B refused -> retry with pinned seqno ok");

// C) ambiguous broadcast (timeout): never resent; "checking"; the chain decides
for (const answer of ["timeout", "network", 500, 408]) {
  sched.length = 0; f = sim({ toncenter: [answer] }); o = await webOrder();
  [res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
  assert.strictEqual(st, 202, answer + JSON.stringify(res)); assert.strictEqual(o.status, "checking"); assert.strictEqual(f.c.posts.length, 1, "ambiguous result not resent: " + answer);
  assert.strictEqual(sched[0].kind, "check"); assert.match(o.message, /NOT being sent again/);
}
// C1) a check before the signed message's valid-until: still checking, nothing posted
const sig = o.execution.signed;
r = await s.runTonRetry(env, o.id, "check", 1, deps(o, f, Date.now() + 5000));
assert.strictEqual(r.reason, "still_checking"); assert.strictEqual(o.status, "checking"); assert.strictEqual(f.c.posts.length, 1);
assert.ok(sched[sched.length - 1].at >= (sig.validUntil + 15) * 1000, "waits until the signed message can no longer land");
// C2) after valid-until, chain unchanged -> provably not sent -> approved + retry (approval still in its window), still nothing posted
r = await s.runTonRetry(env, o.id, "check", 2, deps(o, f, (sig.validUntil + 45) * 1000));
assert.strictEqual(o.status, "approved"); assert.strictEqual(o.execution.unsent.seqno, 7); assert.strictEqual(f.c.posts.length, 1);
// ...and the retry sends with the same seqno exactly once
r = await s.runTonRetry(env, o.id, "retry", 3, deps(o, f));
assert.strictEqual(o.status, "submitted"); assert.strictEqual(f.c.applied.length, 1); assert.strictEqual(signedFields(f.c.posts[1].boc).seqno, 7);
// C3) the "timeout" had actually landed: the check sees the seqno moved -> submitted, never resent
f = sim({ toncenter: ["applied-then-500"] }); o = await webOrder();
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(o.status, "checking"); assert.strictEqual(f.c.applied.length, 1);
r = await s.runTonRetry(env, o.id, "check", 1, deps(o, f));
assert.strictEqual(r.reason, "went_out"); assert.strictEqual(o.status, "submitted"); assert.strictEqual(f.c.posts.length, 1); assert.strictEqual(f.c.applied.length, 1);
// C4) a checking order executed again by hand only reads the chain
f = sim({ toncenter: ["timeout"] }); o = await webOrder();
await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(st, 202); assert.strictEqual(f.c.posts.length, 1);
console.log("C ambiguous never resent ok");

// D) 429, then the chain shows the seqno moved (the node took it after all) -> no fallback, submitted
f = sim({ toncenter: [429] }); o = await webOrder();
const orig = f; let first = true;
const moved = async (url, init) => { const out = await orig(url, init); if (first && url.endsWith("sendBocReturnHash")) { first = false; orig.c.seqno++; } return out; };
moved.c = f.c;
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), moved, testAddr);
assert.strictEqual(st, 200); assert.ok(res.wentOut); assert.strictEqual(o.status, "submitted"); assert.strictEqual(f.c.posts.length, 1);
// D2) 429 and an outgoing transaction since signing (seqno read still old) -> no fallback
f = sim({ toncenter: [429] }); o = await webOrder();
const outTx = async (url, init) => { const r0 = await f(url, init); if (url.endsWith("sendBocReturnHash")) f.c.txs.unshift({ utime: Math.floor(Date.now() / 1000), out_msgs: [{}], in_msg: { msg_type: "ext_in_msg" } }); return r0; };
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), outTx, testAddr);
assert.strictEqual(o.status, "submitted"); assert.strictEqual(f.c.posts.length, 1);
// D3) 429 and the chain can't be read -> no fallback, "checking"
f = sim({ toncenter: [429], txsDown: true }); o = await webOrder();
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(st, 202); assert.strictEqual(o.status, "checking"); assert.strictEqual(f.c.posts.length, 1);
console.log("D chain check before every fallback ok");

// E) parked order, then the wallet seqno moves before the retry -> never signed again, treated as sent
sched.length = 0; f = sim(ALL429()); o = await webOrder();
await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(o.status, "approved"); f.c.seqno = 8;
r = await s.runTonRetry(env, o.id, "retry", 1, deps(o, f));
assert.strictEqual(o.status, "submitted"); assert.strictEqual(f.c.posts.length, 7, "no new post");
console.log("E pinned seqno ok");

// F) a used approval WITHOUT the unsent record never re-opens: no retry, no send
o = await webOrder(); markApprovalUsed(o, "execute"); o.status = "approved";
f = sim();
r = await s.runTonRetry(env, o.id, "retry", 1, deps(o, f));
assert.strictEqual(r.reason, "no_unused_approval"); assert.strictEqual(f.c.posts.length, 0);
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(st, 403); assert.strictEqual(f.c.posts.length, 0);
// a used approval with the unsent record but already sent txs -> not resumable
o = await webOrder(); markApprovalUsed(o, "execute"); o.execution = { unsent: { seqno: 7 } }; o.txs = [{ status: "sent" }];
assert.strictEqual(s.isResumable(o), false);
// changed order fields still invalidate it
o = await webOrder(); markApprovalUsed(o, "execute"); o.status = "approved"; o.execution = { unsent: { seqno: 7, needInit: false, at: new Date().toISOString(), validUntil: 0 } }; o.amount = 20;
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(st, 403); assert.strictEqual(res.reason, "changed"); assert.strictEqual(f.c.posts.length, 0);
console.log("F used approval only resumes for signed-not-broadcast ok");

// G) parked order whose approval runs out: the expiry alarm confirms on chain, then "didn't go through", nothing sent
sched.length = 0; f = sim(ALL429()); o = await webOrder();
await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
const later = Date.parse(o.approval.expiresAt) + 5000;
r = await s.runTonRetry(env, o.id, "expire", 2, deps(o, f, later));
assert.strictEqual(r.reason, "expired"); assert.strictEqual(o.status, "failed"); assert.strictEqual(o.execution.final, "expired");
assert.match(o.message, /^Didn't go through.*Nothing was sent and no TON moved/); assert.strictEqual(f.c.posts.length, 7); assert.strictEqual(f.c.applied.length, 0);
// ...but if the chain can't be read at expiry it is NOT called failed
f = sim(ALL429()); o = await webOrder();
await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
const fDown = sim({ stateDown: true }); fDown.c.seqno = 7;
r = await s.runTonRetry(env, o.id, "expire", 2, deps(o, fDown, Date.parse(o.approval.expiresAt) + 5000));
assert.strictEqual(r.reason, "expire_unconfirmed"); assert.strictEqual(o.status, "approved");
console.log("G expiry ok");

// H) caps, 2% quote check, address pin still apply on the resumed run
f = sim(ALL429()); o = await webOrder();
await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
const hh = { ...mkH(), spentToday: () => 49 };
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, hh, f, testAddr);
assert.strictEqual(res.error, "precheck_failed"); assert.ok(res.problems.some((p) => p.error === "exceeds_daily_cap")); assert.strictEqual(f.c.posts.length, 7);
f = sim(ALL429()); o = await webOrder();
await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f);   // Bradley's real address pin with the test seed -> refused before anything is signed
assert.match(res.message, /ton_key_mismatch/); assert.strictEqual(f.c.posts.length, 7); assert.strictEqual(f.c.applied.length, 0);
console.log("H guards on resume ok");

// I) wording helpers
assert.ok(s.isRefusal(429) && s.isRefusal(503) && s.isRefusal(400) && !s.isRefusal(408) && !s.isRefusal(500) && !s.isRefusal(502));
console.log("ton broadcast tests ok");
