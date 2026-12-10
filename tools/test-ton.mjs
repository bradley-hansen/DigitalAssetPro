// Mock-only checks for worker/dap-otp/ton.js (no network, no secrets):  node tools/test-ton.mjs
import assert from "node:assert";
import * as t from "../worker/dap-otp/ton.js";

// addresses: the verified $MISSION master, friendly <-> raw (raw form is what TonAPI shows)
assert.strictEqual(t.tonRaw(t.MISSION_MASTER), "0:c3860aa6ba1d7a96901a4ef02acd0fb3a3bfc7aa3ad4349c6622115e5f055449");
assert.strictEqual(t.tonFriendly(t.tonRaw(t.MISSION_MASTER), true), t.MISSION_MASTER);
assert.ok(t.isValidTonAddress("UQDSLOFVamNZzdy4LulclcCBEFkRReZ7WscBCLAw3Pg53h3h") && t.isValidTonAddress("EQDSLOFVamNZzdy4LulclcCBEFkRReZ7WscBCLAw3Pg53kAk"));
assert.strictEqual(t.tonRaw("UQDSLOFVamNZzdy4LulclcCBEFkRReZ7WscBCLAw3Pg53h3h"), t.tonRaw("EQDSLOFVamNZzdy4LulclcCBEFkRReZ7WscBCLAw3Pg53kAk"));
assert.ok(!t.isValidTonAddress("EQDSLOFVamNZzdy4LulclcCBEFkRReZ7WscBCLAw3Pg53kAj"), "bad checksum");
assert.ok(!t.isValidTonAddress("0x577793c3771a91422534f7d7568161E80168db83") && !t.isValidTonAddress(""));

// configured address (Bradley's brand-new, uninitialized wallet): TonAPI says nonexist / balance 0 / no jetton wallet / no events -> 0 and empty history
const MY = "UQAExTFNcDwWPiWBOQQ5rIokcQfrWfTZ3ctUV-vjYt_NtCDt";
assert.strictEqual(t.TON_ADDRESS, MY);
assert.ok(t.isValidTonAddress(MY));
assert.strictEqual(t.tonRaw(MY), "0:04c5314d703c163e2581390439ac8a247107eb59f4d9ddcb5457ebe362dfcdb4");
let calls = [];
const env = { OTP_KV: { get: async () => null, put: async () => {} } };
const f = async (url) => {
  calls.push(url);
  const ok = (j) => ({ ok: true, status: 200, json: async () => ({ ...j }) });
  if (url.includes("coinbase.com")) return ok({ price: "0.77" });
  if (url.includes("token_price")) return ok({ [t.MISSION_MASTER]: { usd: 8.238e-9, last_updated_at: 1778065380 } });
  if (url.includes("tonapi.io") && url.includes("/jettons/")) return { ok: false, status: 404, json: async () => ({ error: "no jetton wallet" }) };
  if (url.includes("tonapi.io") && url.includes("/events")) return ok({ events: [], next_from: 0 });
  if (url.includes("tonapi.io")) return ok({ address: t.tonRaw(MY), balance: 0, last_activity: 0, status: "nonexist", is_wallet: true });
  throw new Error("unexpected " + url);
};
const v = await t.readTonView(env, f);
assert.strictEqual(v.configured, true); assert.strictEqual(v.address, MY); assert.strictEqual(v.noWalletMessage, null);
assert.strictEqual(v.ton.qty, 0); assert.strictEqual(v.mission.qty, 0); assert.strictEqual(v.ton.valueUsd, 0); assert.deepStrictEqual(v.errors, []);
assert.strictEqual(v.mission.valueUsd, null); assert.strictEqual(v.mission.priceStale, true);   // stale quote: no dollar value is made from it
assert.strictEqual(v.ton.priceUsd, 0.77); assert.strictEqual(v.mission.priceUsd, 8.238e-9); assert.strictEqual(v.sendEnabled, false); assert.strictEqual(v.stale, false);
assert.ok(calls.some((u) => u.includes("tonapi.io/v2/accounts/" + MY)), "reads the configured address");
assert.deepStrictEqual(await t.fetchTonRows(MY, { TON: 0.77 }, f), []);
// an events 404 (address unknown to TonAPI) also reads as empty history, not an error
assert.deepStrictEqual(await t.fetchTonRows(MY, {}, async () => ({ ok: false, status: 404, json: async () => ({}) })), []);
await assert.rejects(() => t.fetchTonRows(MY, {}, async () => ({ ok: false, status: 500, json: async () => ({}) })));

// TonAPI rate limited (429, common from shared Worker IPs): toncenter answers instead; an address toncenter has never seen = 0 and empty history
{
  const urls = [];
  const rl = async (url) => {
    urls.push(url);
    const ok = (j) => ({ ok: true, status: 200, json: async () => j });
    if (url.includes("tonapi.io")) return { ok: false, status: 429, json: async () => ({}) };
    if (url.includes("toncenter.com") && url.includes("/accountStates")) return ok({ accounts: [], address_book: {} });
    if (url.includes("toncenter.com") && url.includes("/jetton/wallets")) return ok({ jetton_wallets: [] });
    if (url.includes("toncenter.com") && url.includes("/transactions")) return ok({ transactions: [] });
    throw new Error("unexpected " + url);
  };
  assert.deepStrictEqual(await t.fetchTonBalances(MY, rl), { ton: 0, mission: 0 });
  assert.deepStrictEqual(await t.fetchTonRows(MY, {}, rl), []);
  // a funded account via toncenter: balances come through; history with activity is NOT guessed (the 429 is kept, last good rows are served)
  const rl2 = async (url) => {
    const ok = (j) => ({ ok: true, status: 200, json: async () => j });
    if (url.includes("tonapi.io")) return { ok: false, status: 429, json: async () => ({}) };
    if (url.includes("/accountStates")) return ok({ accounts: [{ balance: "2500000000", status: "active" }] });
    if (url.includes("/jetton/wallets")) return ok({ jetton_wallets: [{ balance: "39965178000000000" }] });
    if (url.includes("/transactions")) return ok({ transactions: [{ hash: "x" }] });
    throw new Error("unexpected " + url);
  };
  assert.deepStrictEqual(await t.fetchTonBalances(MY, rl2), { ton: 2.5, mission: 39965178 });
  await assert.rejects(() => t.fetchTonRows(MY, {}, rl2), /http_429/);
  // everything down: an error, never an invented 0
  const down = async () => ({ ok: false, status: 503, json: async () => ({}) });
  await assert.rejects(() => t.fetchTonBalances(MY, down));
  await assert.rejects(() => t.fetchTonRows(MY, {}, down));
}

// MISSION price staleness
const now = Date.parse("2026-12-09T12:00:00Z");
assert.strictEqual(t.parseMissionPrice({ [t.MISSION_MASTER]: { usd: 1e-8, last_updated_at: Math.floor(now / 1000) - 60 } }, now).stale, false);
assert.strictEqual(t.parseMissionPrice({ [t.MISSION_MASTER]: { usd: 1e-8, last_updated_at: Math.floor(now / 1000) - 3 * 86400 } }, now).stale, true);
assert.strictEqual(t.parseMissionPrice({}, now).price, null);

// balances (mock TonAPI shapes)
assert.strictEqual(t.parseTonBalance({ balance: 2500000000 }), 2.5);
assert.strictEqual(t.parseJettonBalance({ balance: "39965178000000000", jetton: { decimals: 9 } }), 39965178);
assert.strictEqual(t.parseJettonBalance({}), null);
const me = "UQDSLOFVamNZzdy4LulclcCBEFkRReZ7WscBCLAw3Pg53h3h", meRaw = t.tonRaw(me);
const other = "0:" + "ab".repeat(32);
const bal = await t.fetchTonBalances(me, async (url) => {
  if (url.endsWith("/jettons/" + t.MISSION_MASTER)) return { ok: false, status: 404, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => ({ balance: 1500000000 }) };
});
assert.deepStrictEqual(bal, { ton: 1.5, mission: 0 });
await assert.rejects(() => t.fetchTonBalances(null));

// history: one row per transfer; TON + the verified jetton only; dust flagged; spam jettons ignored
const events = [
  { event_id: "e1", timestamp: 1790000000, actions: [{ type: "TonTransfer", status: "ok", TonTransfer: { sender: { address: other }, recipient: { address: meRaw }, amount: 3000000000 } }] },
  { event_id: "e2", timestamp: 1790000100, actions: [{ type: "JettonTransfer", status: "ok", JettonTransfer: { sender: { address: meRaw }, recipient: { address: other }, amount: "5000000000", jetton: { address: t.tonRaw(t.MISSION_MASTER), decimals: 9 } } }] },
  { event_id: "e3", timestamp: 1790000200, actions: [{ type: "JettonTransfer", status: "ok", JettonTransfer: { sender: { address: other }, recipient: { address: meRaw }, amount: "9000000000", jetton: { address: "0:" + "cd".repeat(32), decimals: 9 } } }] },
  { event_id: "e4", timestamp: 1790000300, actions: [{ type: "TonTransfer", status: "ok", TonTransfer: { sender: { address: other }, recipient: { address: meRaw }, amount: 1000000 } }] },
  { event_id: "e5", timestamp: 1790000400, in_progress: true, actions: [{ type: "TonTransfer", status: "ok", TonTransfer: { sender: { address: other }, recipient: { address: meRaw }, amount: 1000000000 } }] },
  { event_id: "e6", timestamp: 1790000500, actions: [{ type: "TonTransfer", status: "failed", TonTransfer: { sender: { address: other }, recipient: { address: meRaw }, amount: 1000000000 } }] },
];
const rows = t.rowsFromTonEvents({ address: me, events, prices: { TON: 0.77 } });
assert.deepStrictEqual(rows.map((r) => [r.txHash, r.symbol, r.dir, r.qty]), [["e1", "TON", "in", 3], ["e2", "MISSION", "out", 5], ["e4", "TON", "in", 0.001]]);
assert.strictEqual(rows[0].value, 2.31); assert.strictEqual(rows[1].value, null); assert.strictEqual(rows[0].chain, "ton"); assert.strictEqual(rows[0].source, "onchain");
assert.ok(rows[0].explorerUrl.startsWith("https://tonviewer.com/transaction/e1")); assert.ok(rows[0].counterparty.startsWith("UQ"));
assert.strictEqual(rows[2].dust, true); assert.strictEqual(rows[2].folder, "requests"); assert.ok(!rows[0].dust);
assert.deepStrictEqual(t.rowsFromTonEvents({ address: null, events }), []);
console.log("ok: ton.js mock checks passed");
