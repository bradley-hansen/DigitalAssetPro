// Mock-only checks for the $MISSION buy fixes of Dec 10 2026: chain reads fall back across TonAPI / Orbs TON Access / toncenter v3 / toncenter v2 with spacing,
// an unreadable chain after a refused broadcast is re-read (not given up), extra broadcast routes (Orbs, toncenter v3) get the SAME signed message only after the
// chain shows it unchanged, and a "checking" order always ends in a plain final status (never stuck with no next check). No network: every fetch is mocked
// (unknown URLs throw), the seed is the published @ton/crypto test vector, nothing is ever broadcast:  node tools/test-ton-stuck.mjs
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
const ORBS = "https://ton.access.orbs.network/1/mainnet/toncenter-api-v2";
const ROUTES = { "https://toncenter.com/api/v2/sendBocReturnHash": "toncenter", "https://tonapi.io/v2/blockchain/message": "tonapi", [ORBS + "/sendBocReturnHash"]: "orbs", "https://toncenter.com/api/v3/message": "toncenter3" };

// seqno + valid-until (+ whether a StateInit is attached) out of a signed external message
function signedFields(boc) {
  const sl = Cell.fromBase64(boc).beginParse();
  sl.loadUint(2); sl.loadUint(2); sl.loadAddress(); sl.loadCoins();
  const init = sl.loadBit();
  if (init) {
    if (sl.loadBit()) sl.loadRef();
    else {   // inline StateInit: split_depth? special? code? data? library?
      if (sl.loadBit()) sl.loadUint(5);
      if (sl.loadBit()) sl.loadUint(2);
      for (let i = 0; i < 3; i++) if (sl.loadBit()) sl.loadRef();
    }
  }
  const b = sl.loadBit() ? sl.loadRef().beginParse() : sl;
  assert.strictEqual(b.loadUint(32), 0x7369676e); b.loadUint(32);
  return { validUntil: b.loadUint(32), seqno: b.loadUint(32), init };
}
// chain + services simulator. reads: per host a fail count (the first N reads to that host answer 429). bcast: per route a queue of answers.
function sim({ seqno = 0, state = "uninitialized", bcast = {}, readFails = {}, readsDownFor = {}, now = () => Date.now(), preSignOk = true } = {}) {
  const c = { seqno, state, txs: [], applied: [], posts: [], calls: [], reads: {} };
  const q = { toncenter: [], tonapi: [], orbs: [], toncenter3: [], ...Object.fromEntries(Object.entries(bcast).map(([k, v]) => [k, [...v]])) };
  const ok = (d) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => d });
  const bad = (st, d = {}) => ({ ok: false, status: st, headers: { get: () => null }, json: async () => d });
  const host = (u) => (u.startsWith("https://tonapi.io/") ? "tonapi" : u.startsWith(ORBS) ? "orbs" : u.startsWith("https://toncenter.com/api/v3") ? "toncenter3" : u.startsWith("https://toncenter.com/api/v2") ? "toncenter" : "x");
  const f = async (url, init) => {
    c.calls.push(url);
    if (url.startsWith("https://api.exchange.coinbase.com/products/TON-USD")) return ok({ price: "1.60" });
    if (url.startsWith("https://api.ston.fi/v1/swap/simulate")) return ok({ router_address: s.STON.router, pool_address: s.STON.pool, offer_jetton_wallet: s.STON.ptonWallet, ask_jetton_wallet: s.STON.askWallet, ask_units: "2000000000000000", min_ask_units: "1940000000000000", price_impact: "0.95", fee_units: "1", swap_rate: "1", gas_params: { forward_gas: "300000000", estimated_gas_consumption: "50000000" } });
    if (url.startsWith(`https://tonapi.io/v2/accounts/${TON_ADDRESS}/jettons/`)) return ok({ balance: "1000000000000", jetton: { decimals: 9 } });
    if (url.startsWith("https://toncenter.com/api/v3/account") || url.includes("getAddressBalance")) return bad(429);
    const route = ROUTES[url];
    if (route) {
      const boc = JSON.parse(init.body).boc;
      const a = q[route].length ? q[route].shift() : "ok";
      c.posts.push({ route, boc, answer: a });
      if (a === "network") throw new TypeError("fetch failed");
      if (a === "ok") {
        const fx = signedFields(boc);
        if (fx.seqno === c.seqno && fx.validUntil >= Math.floor(Date.now() / 1000)) { c.applied.push(boc); c.seqno++; c.state = "active"; c.txs.unshift({ utime: Math.floor(Date.now() / 1000), out_msgs: [{}], ext: true }); }
        return route === "tonapi" ? { ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new SyntaxError("empty"); } } : route === "toncenter3" ? ok({ message_hash: "h" }) : ok({ ok: true, result: { hash: "h" } });
      }
      if (a === "ls-reject") return bad(500, { ok: false, error: "LITE_SERVER_UNKNOWN: cannot apply external message to current state : Failed to unpack account state", code: 500 });
      return bad(a);
    }
    // reads
    const h = host(url);
    if (c.posts.length || !preSignOk) { c.reads[h] = (c.reads[h] || 0) + 1; if ((readFails[h] || 0) >= c.reads[h]) return bad(429); }   // the read failures start after the first broadcast
    if (readsDownFor[h] && now() < readsDownFor[h]) return bad(429);
    if (readsDownFor.all && now() < readsDownFor.all) return bad(429);
    const st = c.state === "active" ? "active" : "uninit";
    if (url === `https://tonapi.io/v2/accounts/${TON_ADDRESS}`) return ok({ balance: "5195115394", status: st });
    if (url === `https://tonapi.io/v2/wallet/${TON_ADDRESS}/seqno`) return ok({ seqno: c.seqno });
    if (url.startsWith(ORBS + "/getAddressState") || url.startsWith("https://toncenter.com/api/v2/getAddressState")) return ok({ ok: true, result: c.state === "active" ? "active" : "uninitialized" });
    if (url.startsWith(ORBS + "/runGetMethod") || url.startsWith("https://toncenter.com/api/v2/runGetMethod")) return ok({ ok: true, result: { exit_code: 0, stack: [["num", "0x" + c.seqno.toString(16)]] } });
    if (url.startsWith("https://toncenter.com/api/v3/walletInformation")) return ok(c.state === "active" ? { status: "active", seqno: c.seqno } : { status: "uninit" });
    if (url.startsWith(`https://tonapi.io/v2/blockchain/accounts/${TON_ADDRESS}/transactions`)) return ok({ transactions: c.txs.map((t) => ({ utime: t.utime, out_msgs: t.out_msgs, in_msg: { msg_type: t.ext ? "ext_in_msg" : "int_msg" } })) });
    if (url.startsWith(ORBS + "/getTransactions")) return ok({ ok: true, result: c.txs.map((t) => ({ utime: t.utime, out_msgs: t.out_msgs, in_msg: { source: t.ext ? "" : "EQx" } })) });
    if (url.startsWith("https://toncenter.com/api/v3/transactions")) return ok({ transactions: c.txs.map((t) => ({ now: t.utime, out_msgs: t.out_msgs, in_msg: { source: t.ext ? null : "EQx" } })) });
    throw new Error("unmocked " + url);
  };
  f.c = c; return f;
}
const kv = new Map();
const env = { TON_WALLET_MNEMONIC: TEST, OTP_KV: { get: async (k) => kv.get(k) || null, put: async (k, v) => kv.set(k, v), delete: async (k) => kv.delete(k) } };
const sched = [];
let schedOk = true;
const mkH = () => ({ saveOrder: async () => {}, setStatus: (o, st, m) => { o.status = st; if (m != null) o.message = m; o.history = [...(o.history || []), { status: st }]; }, spentToday: () => 0,
  approvalStatus, markApprovalUsed, scheduleRetry: async (o, at, kind) => { sched.push({ id: o.id, at, kind }); return schedOk; } });
let n = 0;
async function webOrder(minsLeft = 15) {
  const o = { id: "wo_stuck" + (++n), kind: "stonfi", symbol: "MISSION", side: "buy", chain: "ton", amount: 3, amountType: "dollars", status: "awaiting_approval", txs: [], stonfi: {} };
  o.approval = { method: "2fa", approvedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + minsLeft * 60000).toISOString(), hash: await orderHash("wallet", o), usedAt: null };
  return o;
}
const deps = (o, f, now) => ({ loadList: async () => [o], loadConfig: async () => cfg, helpers: mkH(), fetchImpl: f, expectAddress: testAddr, ...(now ? { now: () => now } : {}) });

// 1) the Dec 10 case (uninitialized wallet, seqno 0): toncenter refuses 429 and TonAPI + toncenter reads are rate limited; Orbs answers the read
//    and takes the SAME signed message -> sent exactly once, with the wallet's StateInit
s._resetHostSpacing(); let f = sim({ bcast: { toncenter: [429] }, readFails: { tonapi: 99, toncenter: 99, toncenter3: 99 } }); let o = await webOrder();
let [res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(st, 200, JSON.stringify(res)); assert.strictEqual(o.status, "submitted");
assert.deepStrictEqual(f.c.posts.map((p) => [p.route, p.answer]), [["toncenter", 429], ["orbs", "ok"]]);
assert.strictEqual(f.c.posts[0].boc, f.c.posts[1].boc); assert.strictEqual(f.c.applied.length, 1); assert.ok(signedFields(f.c.posts[0].boc).init, "needInit message carries the StateInit");
assert.strictEqual(o.txs.length, 1); assert.strictEqual(o.txs[0].route, "orbs");
assert.ok(o.execution.broadcast.tried.some((t) => t.check === "unchanged" && t.src === "orbs"), JSON.stringify(o.execution.broadcast.tried));
console.log("1 orbs read + orbs route after toncenter 429 ok");

// 2) every read source rate limited for the first round right after the refusal: the check is RE-READ (not given up), then the fallback goes out
s._resetHostSpacing(); slept.length = 0;
f = sim({ bcast: { toncenter: [429] }, readFails: { tonapi: 1, orbs: 1, toncenter3: 1, toncenter: 1 } }); o = await webOrder();
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(st, 200, JSON.stringify(res)); assert.strictEqual(o.status, "submitted"); assert.deepStrictEqual(f.c.posts.map((p) => p.route), ["toncenter", "orbs"]);
const tr = o.execution.broadcast.tried; assert.ok(tr.some((t) => t.check === "unchanged"), JSON.stringify(tr));
assert.ok(slept.includes(2000), "re-read after a short wait");
console.log("2 unreadable chain re-read, fallback not skipped ok");

// 3) every route refuses (429s + a liteserver rejection): the same message is offered on every route, each after an "unchanged" check; then parked (approved, pinned seqno)
s._resetHostSpacing(); sched.length = 0;
f = sim({ bcast: { toncenter: [429, 429], orbs: ["ls-reject", 429], tonapi: [429, 429], toncenter3: [429] } }); o = await webOrder();
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(st, 503); assert.strictEqual(o.status, "approved"); assert.strictEqual(f.c.applied.length, 0);
assert.deepStrictEqual(f.c.posts.map((p) => p.route), ["toncenter", "orbs", "tonapi", "toncenter3", "orbs", "toncenter", "tonapi"]);
assert.strictEqual(new Set(f.c.posts.map((p) => p.boc)).size, 1, "one signed message for every route");
assert.strictEqual(o.execution.broadcast.tried.filter((t) => t.check === "unchanged").length, 7, JSON.stringify(o.execution.broadcast.tried));
assert.ok(o.execution.broadcast.tried.some((t) => t.code === "rejected_500"));
assert.strictEqual(o.execution.unsent.seqno, 0); assert.ok(o.execution.unsent.needInit);
// spacing: no two calls to one host back to back without a pause
assert.ok(slept.some((ms) => ms > 900 && ms <= 1100), "same-host calls spaced ~1.1s");
// the retry re-signs with the SAME seqno and goes out once
r: { const r = await s.runTonRetry(env, o.id, "retry", 1, deps(o, f)); assert.strictEqual(o.status, "submitted", JSON.stringify(r)); }
assert.strictEqual(f.c.applied.length, 1); assert.strictEqual(signedFields(f.c.posts.at(-1).boc).seqno, 0);
console.log("3 all routes refused -> same message everywhere, parked, retried once ok");

const NOPOST = { preSignOk: false };
// 4) the stuck order: "checking", approval expired, signed message expired, alarm runs past the old cap of 12, chain readable -> plain final "didn't go through", nothing sent
s._resetHostSpacing();
const stuck = async () => {
  const x = await webOrder(15); markApprovalUsed(x, "execute");
  const signedAt = Date.now() - 16 * 60000;
  x.approval.approvedAt = new Date(signedAt - 60000).toISOString(); x.approval.expiresAt = new Date(signedAt + 14 * 60000).toISOString();
  x.status = "checking"; x.execution = { signed: { seqno: 0, needInit: true, at: new Date(signedAt).toISOString(), validUntil: Math.floor(signedAt / 1000) + 60, msgHash: "m" },
    unsent: { seqno: 0, needInit: true, at: new Date(signedAt - 200000).toISOString(), validUntil: Math.floor(signedAt / 1000) - 140, msgHash: "u" }, check: { n: 4, state: "unknown" }, nextRetryAt: null, nextKind: null, signings: 3 };
  return x;
};
f = sim(); o = await stuck();
let r = await s.runTonRetry(env, o.id, "check", 13, deps(o, f));
assert.strictEqual(r.reason, "not_sent_expired"); assert.strictEqual(o.status, "failed"); assert.strictEqual(o.execution.final, "expired");
assert.match(o.message, /^Didn't go through.*Nothing was sent/); assert.strictEqual(f.c.posts.length, 0); assert.strictEqual(o.execution.nextRetryAt, null);
// same through the /check entry (executeTonBuy on a checking order): reads only
f = sim(); o = await stuck(); [res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(o.status, "failed"); assert.strictEqual(f.c.posts.length, 0); assert.ok(!f.c.calls.some((u) => u.includes("ston.fi")), "no quote, no signing");
console.log("4 stuck checking order settles read-only ok");

// 5) chain unreadable: keeps checking on a backoff with nextRetryAt ALWAYS set (even when the alarm can't be set), then a plain "unconfirmed" final status
s._resetHostSpacing(); sched.length = 0;
f = sim({ ...NOPOST, readFails: { tonapi: 1e9, orbs: 1e9, toncenter3: 1e9, toncenter: 1e9 } }); o = await stuck();
const sigVU = o.execution.signed.validUntil;
o.execution.check.lastOk = { at: new Date((sigVU - 30) * 1000).toISOString(), state: "unchanged" };
let t = (sigVU + 100) * 1000;
r = await s.runTonRetry(env, o.id, "check", 20, deps(o, f, t));
assert.strictEqual(r.reason, "still_checking"); assert.strictEqual(o.status, "checking"); assert.ok(o.execution.nextRetryAt); assert.strictEqual(o.execution.nextKind, "check");
assert.strictEqual(sched.at(-1).kind, "check"); assert.ok(Array.isArray(o.execution.check.fails) && o.execution.check.fails.length > 0);
schedOk = false;
r = await s.runTonRetry(env, o.id, "check", 21, deps(o, f, t + 240000));
assert.strictEqual(o.status, "checking"); assert.ok(o.execution.nextRetryAt, "nextRetryAt set even when the alarm failed"); assert.strictEqual(o.execution.check.scheduled, false);
schedOk = true;
r = await s.runTonRetry(env, o.id, "check", 22, deps(o, f, (sigVU + s.BCAST.checkWindowSec) * 1000 + 1));
assert.strictEqual(r.reason, "unconfirmed"); assert.strictEqual(o.status, "unconfirmed"); assert.strictEqual(o.execution.final, "unconfirmed"); assert.strictEqual(o.execution.nextRetryAt, null);
assert.match(o.message, /^Not confirmed: .*As of the last successful read \(\d{1,2}:\d{2} [AP]M ET\) your TON wallet showed no send\. It won't be sent or retried\./);
assert.ok(o.message.length <= 300); assert.strictEqual(f.c.posts.length, 0);
// the alarm cap also ends it (no silent stop)
f = sim({ ...NOPOST, readFails: { tonapi: 1e9, orbs: 1e9, toncenter3: 1e9, toncenter: 1e9 } }); o = await stuck();
r = await s.runTonRetry(env, o.id, "check", s.BCAST.checkRunsCap, deps(o, f, (sigVU + 100) * 1000));
assert.strictEqual(o.status, "unconfirmed"); assert.match(o.message, /couldn't be read after signing/);
// an "unconfirmed" order: an alarm does nothing; /check reads only -> unchanged = didn't go through; moved = submitted
r = await s.runTonRetry(env, o.id, "retry", 1, deps(o, f)); assert.strictEqual(r.reason, "not_pending");
f = sim(); [res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(o.status, "failed"); assert.strictEqual(o.execution.final, "expired"); assert.strictEqual(f.c.posts.length, 0);
o = await stuck(); o.status = "unconfirmed"; f = sim({ seqno: 1, state: "active" });
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(o.status, "submitted"); assert.strictEqual(f.c.posts.length, 0);
console.log("5 unreadable chain -> bounded backoff -> plain final status ok");

// 6) a checking order whose chain shows the wallet moved -> submitted, never resent
f = sim({ seqno: 1, state: "active" }); o = await stuck();
r = await s.runTonRetry(env, o.id, "check", 30, deps(o, f)); assert.strictEqual(r.reason, "went_out"); assert.strictEqual(o.status, "submitted"); assert.strictEqual(f.c.posts.length, 0);
console.log("6 moved -> submitted ok");

// 7) a parked (approved, signed-not-sent) order past the retry run cap still gets its expiry check, and an unreadable chain at expiry ends "unconfirmed" after the window
sched.length = 0; f = sim({ bcast: { toncenter: [429, 429], orbs: [429, 429], tonapi: [429, 429], toncenter3: [429] } }); o = await webOrder();
await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr); assert.strictEqual(o.status, "approved");
sched.length = 0;
r = await s.runTonRetry(env, o.id, "retry", s.RETRY_RUNS_CAP, deps(o, f));
assert.strictEqual(r.reason, "run_cap"); assert.strictEqual(sched.at(-1).kind, "expire"); assert.strictEqual(o.execution.nextKind, "expire");
const fd = sim({ ...NOPOST, readFails: { tonapi: 1e9, orbs: 1e9, toncenter3: 1e9, toncenter: 1e9 } });
r = await s.runTonRetry(env, o.id, "expire", 14, deps(o, fd, Date.parse(o.approval.expiresAt) + 5000));
assert.strictEqual(r.reason, "expire_unconfirmed"); assert.strictEqual(o.status, "approved"); assert.ok(o.execution.nextRetryAt);
r = await s.runTonRetry(env, o.id, "expire", 15, deps(o, fd, Date.parse(o.approval.expiresAt) + s.BCAST.checkWindowSec * 1000 + 1));
assert.strictEqual(r.reason, "unconfirmed"); assert.strictEqual(o.status, "unconfirmed"); assert.strictEqual(fd.c.posts.length, 0);
console.log("7 parked order always ends ok");

// 8) an ambiguous answer on an extra route is never resent; the order checks and settles
s._resetHostSpacing(); sched.length = 0; f = sim({ bcast: { toncenter: [429], orbs: ["network"] } }); o = await webOrder();
[res, st] = await s.executeTonBuy(env, cfg, o, [], true, mkH(), f, testAddr);
assert.strictEqual(st, 202); assert.strictEqual(o.status, "checking"); assert.strictEqual(f.c.posts.length, 2); assert.ok(o.execution.nextRetryAt);
console.log("8 ambiguous extra route not resent ok");

// 9) chainCheck on an ACTIVE wallet still scans transactions (seqno unchanged but an outgoing tx = moved); uninitialized needs only the state read
f = sim({ seqno: 5, state: "active" }); f.c.txs.unshift({ utime: Math.floor(Date.now() / 1000), out_msgs: [{}], ext: true });
let cc = await s.chainCheck({ seqno: 5, needInit: false, at: new Date().toISOString() }, f); assert.strictEqual(cc.state, "moved");
f = sim(); cc = await s.chainCheck({ seqno: 0, needInit: true, at: new Date().toISOString() }, f); assert.strictEqual(cc.state, "unchanged"); assert.ok(!f.c.calls.some((u) => /transactions/i.test(u)));
f = sim({ ...NOPOST, readFails: { tonapi: 1e9 } }); cc = await s.chainCheck({ seqno: 0, needInit: true, at: new Date().toISOString() }, f); assert.strictEqual(cc.src, "orbs");
f = sim({ ...NOPOST, readFails: { tonapi: 1e9, orbs: 1e9 } }); cc = await s.chainCheck({ seqno: 0, needInit: true, at: new Date().toISOString() }, f); assert.strictEqual(cc.src, "toncenter3");
f = sim({ ...NOPOST, readFails: { tonapi: 1e9, orbs: 1e9, toncenter3: 1e9 } }); cc = await s.chainCheck({ seqno: 0, needInit: true, at: new Date().toISOString() }, f); assert.strictEqual(cc.src, "toncenter");
console.log("9 chain read sources ok");
assert.strictEqual(kv.size, 0);
console.log("ton stuck/route tests ok");
