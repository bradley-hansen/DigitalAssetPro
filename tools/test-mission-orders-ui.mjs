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
assert.strictEqual(stonfiMsg({ status: "failed", message: "http_429", txs: [] }), "Failed: a TON data service was rate limited (HTTP 429). Nothing was sent.");
assert.match(stonfiMsg({ status: "failed", message: "http_503", txs: [] }), /^Failed: a TON data service returned an error \(HTTP 503\)\. Nothing was sent\.$/);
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
console.log("mission order row wording ok");
