// Mock-only check of the $MISSION request-row wording in dashboard.js (stonfiMsg / stonfiStatus): node tools/test-mission-orders-ui.mjs
import assert from "node:assert";
import fs from "node:fs";
const src = fs.readFileSync(new URL("../dashboard.js", import.meta.url), "utf8");
const block = src.slice(src.indexOf("const MB_OPEN_STATES"), src.indexOf("function fillOrderList"));
let active = false;
const fmtCoins = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 6 });
const apState = () => (active ? "active" : "none");
const { stonfiMsg, stonfiStatus } = new Function("fmtCoins", "apState", block + "; return { stonfiMsg, stonfiStatus };")(fmtCoins, apState);
// the failed order from 2026-12-10: raw http_429, nothing sent
assert.strictEqual(stonfiMsg({ status: "failed", message: "http_429", txs: [] }), "Didn't go through: the TON network was busy (rate limited), so the buy was never accepted. Nothing was sent and no TON moved. Request it again.");
assert.match(stonfiMsg({ status: "failed", message: "http_503", txs: [] }), /^Didn't go through: a TON network service returned an error \(HTTP 503\)\. Nothing was sent and no TON moved\./);
assert.ok(!/http_/.test(stonfiMsg({ status: "failed", message: "http_429", txs: [] })));
assert.deepStrictEqual(stonfiStatus({ status: "failed", message: "http_429", txs: [] }), ["Didn't go through", "bad"]);
assert.match(stonfiMsg({ status: "failed", message: "ton_key_mismatch", txs: [] }), /^Failed: ton_key_mismatch\. Nothing was sent\.$/);
assert.match(stonfiMsg({ status: "failed", message: "boom", txs: [{ status: "sent", hash: "x" }] }), /Check the transaction link/);
assert.strictEqual(stonfiMsg({ status: "confirmed", filledQty: 2079945.95 }), "Received 2,079,945.95 MISSION in your TON wallet.");
assert.deepStrictEqual(stonfiStatus({ status: "executing" }), ["Approved with 2FA, buying…", "prog"]);
assert.deepStrictEqual(stonfiStatus({ status: "approved" }), ["Approved with 2FA, buying…", "prog"]);
assert.strictEqual(stonfiStatus({ status: "awaiting_approval" }), null);
active = true; assert.deepStrictEqual(stonfiStatus({ status: "awaiting_approval" }), ["Approved with 2FA, buying…", "prog"]);
assert.strictEqual(stonfiStatus({ status: "failed" }), null);
// a retryable pre-broadcast message from the Worker is shown as is while the order still waits
assert.match(stonfiMsg({ status: "awaiting_approval", message: "The STON.fi quote service was busy…" }), /^The STON\.fi quote service/);
// auto-retry states from the Worker
const exp = { status: "failed", message: "Didn't go through: the TON data services stayed busy or rate limited until your approval expired. Nothing was sent and no TON moved. Request the buy again.", execution: { final: "expired" }, txs: [] };
assert.strictEqual(stonfiMsg(exp), exp.message);
assert.deepStrictEqual(stonfiStatus(exp), ["Didn't go through", "bad"]);
active = true;
assert.deepStrictEqual(stonfiStatus({ status: "awaiting_approval", execution: { nextRetryAt: "2026-12-10T18:00:00Z" } }), ["Approved with 2FA, retrying…", "prog"]);
assert.deepStrictEqual(stonfiStatus({ status: "awaiting_approval", execution: { attempts: 1 } }), ["Approved with 2FA, buying…", "prog"]);
// broadcast states (2026-12-10 fix): signed but refused -> retrying; unclear answer -> checking
active = false;
assert.deepStrictEqual(stonfiStatus({ status: "approved", execution: { unsent: { seqno: 0 }, nextRetryAt: "2026-12-10T20:10:00Z" } }), ["Approved with 2FA, retrying…", "prog"]);
assert.deepStrictEqual(stonfiStatus({ status: "approved", execution: { unsent: { seqno: 0 } } }), ["Approved with 2FA, not sent yet", "wait"]);
assert.deepStrictEqual(stonfiStatus({ status: "checking", execution: {} }), ["Checking if it went out…", "wait"]);
assert.match(stonfiMsg({ status: "approved", message: "The TON network was busy (HTTP 429) and didn't accept the buy, so nothing was sent and no TON moved. Your 2FA approval still counts: the buy is retrying automatically while your approval lasts." }), /retrying automatically/);
console.log("mission order row wording ok");

// submitMissionBuy retries a transient "couldn't read the TON balance" itself (3 tries) before the red line; other problems show at once; no duplicate on success
{
  const body = src.slice(src.indexOf("async function submitMissionBuy"), src.indexOf("/* ------------------------------ Send sheet"));
  const pt = src.slice(src.indexOf("function mbProblemText"), src.indexOf("function mbRender"));
  const run = async (replies) => {
    const els = {}; const $ = (id) => (els[id] ||= { textContent: "", hidden: true, disabled: false, value: "5", classList: { toggle() {} } });
    const calls = []; const mb = { busy: false, open: true, quote: { res: { ok: true }, key: "5" } };
    const fetch = async (url, init) => { calls.push(JSON.parse(init.body)); const [st, d] = replies[Math.min(calls.length - 1, replies.length - 1)]; return { ok: st < 300, status: st, json: async () => d }; };
    const shown = []; let orders = [];
    const mk = new Function("$", "mb", "mbCheck", "mbKeyReady", "fetch", "API", "authHeaders", "setTimeout", "money", "fmtCoins", "renderMissionOrders", "loadWallet", "mbRender", "MB_KEY_OFF", "WALLET_ERR", "walletOrdersRef",
      "let walletOrders = walletOrdersRef; " + pt + body + "; return submitMissionBuy;");
    const fn = mk($, mb, () => ({ ok: true, raw: "5" }), () => true, fetch, "", async () => ({}), (f) => f(), (n) => "$" + n, (n) => String(n), () => {}, () => {}, () => {}, "key off", {}, orders);
    await fn();
    return { calls: calls.length, msg: $("mb-msg") };
  };
  const ok = { order: { id: "wo_1", usdEstimate: 5, quote: { expectedMission: 100 } } };
  const bal = [503, { error: "ton_balance_unavailable", problems: [{ error: "ton_balance_unavailable" }], retryable: true }];
  let r = await run([bal, [201, ok]]); assert.strictEqual(r.calls, 2); assert.match(r.msg.textContent, /Buy request sent for approval/);
  r = await run([bal, bal, bal]); assert.strictEqual(r.calls, 3); assert.match(r.msg.textContent, /after 3 tries.*No request was created and nothing was sent/);
  r = await run([[400, { error: "insufficient_ton", problems: [{ error: "insufficient_ton", needTon: 5, haveTon: 3 }] }]]); assert.strictEqual(r.calls, 1); assert.match(r.msg.textContent, /Not enough TON/);
  r = await run([[201, ok]]); assert.strictEqual(r.calls, 1);
  console.log("mission buy request retry ok");
}
// stuck-checking fix (dashboard.js v115): plain final statuses
const unc = { status: "unconfirmed", message: "Not confirmed: the TON data services stayed rate limited, so the last check couldn't finish. As of the last successful read (3:45 PM ET) your TON wallet showed no send. It won't be sent or retried. Check your wallet before requesting again.", execution: { final: "unconfirmed" }, txs: [] };
assert.deepStrictEqual(stonfiStatus(unc), ["Not confirmed, no send seen", "bad"]); assert.strictEqual(stonfiMsg(unc), unc.message);
const exp2 = { status: "failed", message: "Didn't go through: the TON network stayed busy and never accepted the buy before your approval expired. Nothing was sent and no TON moved. Request the buy again.", execution: { final: "expired" }, txs: [] };
assert.deepStrictEqual(stonfiStatus(exp2), ["Didn't go through", "bad"]);
assert.deepStrictEqual(stonfiStatus({ status: "approved", execution: { unsent: { seqno: 0 }, nextRetryAt: "2026-12-10T21:00:00Z", nextKind: "expire" } }), ["Approved with 2FA, not sent yet", "wait"]);
assert.deepStrictEqual(stonfiStatus({ status: "approved", execution: { unsent: { seqno: 0 }, nextRetryAt: "2026-12-10T21:00:00Z", nextKind: "retry" } }), ["Approved with 2FA, retrying…", "prog"]);
assert.ok(/unconfirmed: \["Not confirmed", "bad"\]/.test(src), "WALLET_STATUS has the unconfirmed label");
assert.ok(/o\.status === "checking" && \(!\(o\.execution && o\.execution\.nextRetryAt\)/.test(src), "dashboard asks for the read-only check when a check is overdue");
