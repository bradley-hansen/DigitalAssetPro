// Mock-only checks for worker/dap-otp/ton.js (no network, no secrets):  node tools/test-ton.mjs
import assert from "node:assert";
import * as t from "../worker/dap-otp/ton.js";
t._setSleepForTests(async () => {});   // retries back off for real in the Worker; never wait in a test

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
const kvStore = new Map();
const env = { OTP_KV: { get: async (k) => kvStore.get(k) || null, put: async (k, v) => { kvStore.set(k, v); } } };
const f = async (url) => {
  calls.push(url);
  const ok = (j) => ({ ok: true, status: 200, json: async () => ({ ...j }) });
  if (url.includes("coinbase.com")) return ok({ price: "0.77" });
  if (url.includes("geckoterminal.com") && url.endsWith("/trades")) return ok({ data: [
    { attributes: { block_timestamp: "2026-12-09T19:20:56Z", kind: "sell", from_token_address: t.MISSION_MASTER, to_token_address: "EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c", price_from_in_usd: "0.0000000076965082567006", price_to_in_usd: "0.771158", is_anomalous: false } },
    { attributes: { block_timestamp: "2026-12-10T06:15:44Z", kind: "buy", from_token_address: "EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c", to_token_address: t.MISSION_MASTER, price_from_in_usd: "0.764446", price_to_in_usd: "0.00000000827757184792248", is_anomalous: false } },
    { attributes: { block_timestamp: "2026-12-10T07:00:00Z", kind: "buy", from_token_address: "x", to_token_address: t.MISSION_MASTER, price_to_in_usd: "1", is_anomalous: true } }] });
  if (url.includes("geckoterminal.com")) return ok({ data: { attributes: { reserve_in_usd: "0.2394" } } });
  if (url.includes("tonapi.io") && url.includes("/jettons/")) return { ok: false, status: 404, json: async () => ({ error: "no jetton wallet" }) };
  if (url.includes("tonapi.io") && url.includes("/events")) return ok({ events: [], next_from: 0 });
  if (url.includes("tonapi.io")) return ok({ address: t.tonRaw(MY), balance: 0, last_activity: 0, status: "nonexist", is_wallet: true });
  throw new Error("unexpected " + url);
};
const v = await t.readTonView(env, f);
assert.strictEqual(v.configured, true); assert.strictEqual(v.address, MY); assert.strictEqual(v.noWalletMessage, null);
assert.strictEqual(v.ton.qty, 0); assert.strictEqual(v.mission.qty, 0); assert.strictEqual(v.ton.valueUsd, 0); assert.deepStrictEqual(v.errors, []);
assert.strictEqual(v.mission.valueUsd, 0); assert.strictEqual(v.mission.priceStale, false); assert.strictEqual(v.mission.thin, true);   // price = the pool's last trade (qty 0 here)
assert.strictEqual(v.mission.priceAsOf, "2026-12-10T06:15:44.000Z"); assert.strictEqual(v.mission.poolReserveUsd, 0.2394); assert.strictEqual(v.mission.priceSource, "geckoterminal");
assert.strictEqual(v.ton.priceUsd, 0.77); assert.strictEqual(v.mission.priceUsd, 8.27757184792248e-9); assert.strictEqual(v.sendEnabled, false); assert.strictEqual(v.stale, false);
assert.ok(calls.some((u) => u.includes("tonapi.io/v2/accounts/" + MY)), "reads the configured address");
// GeckoTerminal throttles the Worker's shared IPs (429): the last good last-trade price is kept in KV and used (flagged cached) instead of a blank row
{
  kvStore.delete("wallet:ton-last");
  assert.ok(kvStore.get(t.MISSION_PRICE_KEY), "last good price saved");
  const f429 = async (url) => (url.includes("geckoterminal.com") ? { ok: false, status: 429, json: async () => ({}) } : f(url));
  const v2 = await t.readTonView(env, f429);
  assert.strictEqual(v2.mission.priceUsd, 8.27757184792248e-9); assert.strictEqual(v2.mission.priceCached, true); assert.strictEqual(v2.mission.priceAsOf, "2026-12-10T06:15:44.000Z");
  kvStore.delete("wallet:ton-last"); kvStore.delete(t.MISSION_PRICE_KEY);
  const v3 = await t.readTonView(env, f429);
  assert.strictEqual(v3.mission.priceUsd, null); assert.strictEqual(v3.mission.valueUsd, null); assert.ok(v3.errors.includes("mission_price_unavailable"));
  kvStore.delete("wallet:ton-last");
}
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
    if (url.includes("toncenter.com") && url.includes("/jetton/transfers")) return ok({ jetton_transfers: [] });
    throw new Error("unexpected " + url);
  };
  assert.deepStrictEqual(await t.fetchTonBalances(MY, rl), { ton: 0, mission: 0, babydoge: 0 });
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
  assert.deepStrictEqual(await t.fetchTonBalances(MY, rl2), { ton: 2.5, mission: 39965178, babydoge: 39965178 });
  await assert.rejects(() => t.fetchTonRows(MY, {}, rl2), /http_429/);
  // everything down: an error, never an invented 0
  const down = async () => ({ ok: false, status: 503, json: async () => ({}) });
  await assert.rejects(() => t.fetchTonBalances(MY, down));
  await assert.rejects(() => t.fetchTonRows(MY, {}, down));
}

// toncenter v3 shapes captured from the real deposits (2026-12-10 ET): same row ids as TonAPI events, aborted credit on an uninit account kept, jetton notifications not counted as TON
{
  const E1 = "147e55304e84b69cfa56d9846338375696c59c1512534da21ef9a494c85fe595", E2 = "c08fe907a5e633d7f8591091a3992f88d8babe35d0b76269745184e357a77896";
  const E3 = "2cbbc7ace5b6fbaef8686db0e23d827ac77728256579957650ee859042f3e06d", E4 = "418f3a6b03360230f87980a312dd73d1f35e82299d7f2c432786096da685365d";
  const b64 = (h) => Buffer.from(h, "hex").toString("base64");
  const SENDER = "0:2D5E2D86C3FE1E604DB99E4377028DDF8D5E6D020A75A26D147FD6F7C4F58ACB", ME = "0:04C5314D703C163E2581390439AC8A247107EB59F4D9DDCB5457EBE362DFCDB4", JSENDER = "0:AFBF3211C566E546F7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const act = (h, ts, type, details) => ({ trace_id: b64(h), start_utime: ts, success: true, type, details });
  const actions = [
    act(E4, 1796915839, "jetton_transfer", { asset: "0:C3860AA6BA1D7A96901A4EF02ACD0FB3A3BFC7AA3AD4349C6622115E5F055449", sender: JSENDER, receiver: ME, amount: "1000000000" }),
    act(E3, 1796915815, "jetton_transfer", { asset: "0:960E3E3D1C52274B04A4E3D780A38EFA135601CB02E816E499E8E3B7C7B8E63F", sender: JSENDER, receiver: ME, amount: "1000000000" }),   // BabyDoge on TON: listed as BABYDOGE (its own network of the BABYDOGE coin)
    act(E2, 1796915742, "ton_transfer", { source: SENDER, destination: ME, value: "3030000000", comment: null, encrypted: false }),
    act(E1, 1796915461, "ton_transfer", { source: SENDER, destination: ME, value: "1000000000", comment: null, encrypted: false }),
  ];
  const pr = { TON: 0.75 };
  const ra = t.rowsFromToncenterActions({ address: MY, actions, prices: pr });
  assert.deepStrictEqual(ra.map((r) => [r.txHash, r.symbol, r.dir, r.qty]), [[E4, "MISSION", "in", 1], [E3, "BABYDOGE", "in", 1], [E2, "TON", "in", 3.03], [E1, "TON", "in", 1]]);
  // the same transfers as TonAPI events give identical row ids (no doubles when TonAPI answers later)
  const mkEv = (id, ts, act) => ({ event_id: id, timestamp: ts, actions: [act] });
  const re = t.rowsFromTonEvents({ address: MY, prices: pr, events: [
    mkEv(E4, 1796915839, { type: "JettonTransfer", status: "ok", JettonTransfer: { sender: { address: JSENDER.toLowerCase() }, recipient: { address: ME.toLowerCase() }, amount: "1000000000", jetton: { address: t.tonRaw(t.MISSION_MASTER), decimals: 9 } } }),
    mkEv(E3, 1796915815, { type: "JettonTransfer", status: "ok", JettonTransfer: { sender: { address: JSENDER.toLowerCase() }, recipient: { address: ME.toLowerCase() }, amount: "1000000000", jetton: { address: t.tonRaw(t.BABYDOGE_TON_MASTER), decimals: 9 } } }),
    mkEv(E2, 1796915742, { type: "TonTransfer", status: "ok", TonTransfer: { sender: { address: SENDER.toLowerCase() }, recipient: { address: ME.toLowerCase() }, amount: 3030000000 } }),
    mkEv(E1, 1796915461, { type: "TonTransfer", status: "ok", TonTransfer: { sender: { address: SENDER.toLowerCase() }, recipient: { address: ME.toLowerCase() }, amount: 1000000000 } })] });
  assert.deepStrictEqual(ra.map((r) => r.id), re.map((r) => r.id));
  assert.strictEqual(ra[3].value, 0.75); assert.strictEqual(ra[3].at, new Date(1796915461 * 1000).toISOString()); assert.ok(ra[3].explorerUrl.endsWith(E1)); assert.ok(ra[3].counterparty.startsWith("UQ"));
  // /transactions: the aborted credit (uninit account, credit_ph) is kept; a jetton notification (opcode) and a 1-nanoton ping with a body are not TON receives
  const tx = (h, now, value, extra = {}) => ({ account: ME, hash: b64("aa".repeat(32)), trace_id: b64(h), now, description: { aborted: true, credit_ph: { credit: value } }, in_msg: { source: SENDER, destination: ME, value, bounced: false, opcode: null, message_content: { decoded: { "@type": "empty_cell" } }, ...extra } });
  const rt = t.rowsFromToncenterTxs({ address: MY, prices: pr, txs: [
    tx(E2, 1796915742, "3030000000"), tx(E1, 1796915461, "1000000000", { message_content: { decoded: { "@type": "text_comment", comment: "hi" } } }),
    tx(E4, 1796915839, "1", { opcode: "0x7362d09c" }), tx("bb".repeat(32), 1796915900, "5000000000", { bounced: true })] });
  assert.deepStrictEqual(rt.map((r) => [r.txHash, r.qty]), [[E2, 3.03], [E1, 1]]); assert.strictEqual(rt[1].memo, "hi"); assert.strictEqual(rt[0].id, ra[2].id);
  // TonAPI rate limited, toncenter actions answers: the receives show
  const f429 = async (url) => {
    if (url.includes("tonapi.io")) return { ok: false, status: 429, json: async () => ({}) };
    if (url.includes("/actions")) return { ok: true, status: 200, json: async () => ({ actions }) };
    throw new Error("unexpected " + url);
  };
  assert.deepStrictEqual((await t.fetchTonRows(MY, pr, f429)).map((r) => r.id), ra.map((r) => r.id));
  // actions rate limited too: transactions answers
  const fTx = async (url) => {
    if (url.includes("tonapi.io") || url.includes("/actions")) return { ok: false, status: 429, json: async () => ({}) };
    if (url.includes("/transactions")) return { ok: true, status: 200, json: async () => ({ transactions: [tx(E1, 1796915461, "1000000000")] }) };
    if (url.includes("/jetton/transfers")) return { ok: true, status: 200, json: async () => ({ jetton_transfers: [] }) };
    throw new Error("unexpected " + url);
  };
  assert.deepStrictEqual((await t.fetchTonRows(MY, pr, fTx)).map((r) => [r.txHash, r.qty]), [[E1, 1]]);
  // all blocked: an error naming every step, never an empty list
  await assert.rejects(() => t.fetchTonRows(MY, pr, async () => ({ ok: false, status: 429, json: async () => ({}) })), /http_429\+actions_429\+split_429\+v2_429\+tonapi_bc_429/);
  // balance: toncenter v2 answers when TonAPI and v3 are rate limited
  const fBal = async (url) => {
    if (url.includes("getAddressBalance")) return { ok: true, status: 200, json: async () => ({ ok: true, result: "4029999999" }) };
    return { ok: false, status: 429, json: async () => ({}) };
  };
  const b = await t.fetchTonBalances(MY, fBal);
  assert.strictEqual(b.ton, 4.029999999); assert.strictEqual(b.mission, null);
}

// receive-time cost basis: TON receives are priced from the Coinbase TON-USD candle at the receive; MISSION is priced from its TON pool (1-minute candle, else the last trade before the receive); no price = unpriced, never guessed
{
  const cb = await import("../worker/dap-otp/costbasis.js");
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("api.exchange.coinbase.com/products/TON-USD/candles")) { const S = Math.floor(Date.parse(new URL(u).searchParams.get("start")) / 1000); return { ok: true, status: 200, json: async () => [[S, 0.7, 0.8, 0.7, 0.75, 10]] }; }
    if (u.includes("geckoterminal.com/api/v2/networks/ton/pools/" + t.MISSION_POOL + "/ohlcv/minute")) {
      const before = Number(new URL(u).searchParams.get("before_timestamp"));
      return { ok: true, status: 200, json: async () => ({ data: { attributes: { ohlcv_list: [[1796883300, 7.6965082567006e-09, 8.27757184792248e-09, 7.6965082567006e-09, 8.27757184792248e-09, 0.084], [1796844000, 8e-9, 8e-9, 7.6965082567006e-09, 7.6965082567006e-09, 0.077]].filter((c) => c[0] <= before) } } }) };
    }
    throw new Error("unexpected fetch " + u);
  };
  try {
    const mk = (id, sym, qty, ts) => ({ id, symbol: sym, dir: "in", type: "deposit", qty, at: new Date(ts * 1000).toISOString(), source: "onchain", chain: "ton", txHash: id, bucket: "history" });
    const rows = [mk("e1", "TON", 1, 1796915461), mk("e2", "TON", 3.03, 1796915742), mk("e4", "MISSION", 1, 1796915839)];
    const store = { prices: {}, dirty: false };
    const r = await cb.computeCostBasis(rows, { store });
    const ton = r.keys["TON@ton"], mis = r.keys["MISSION@ton"];
    assert.strictEqual(ton.unpriced, 0); assert.strictEqual(ton.remainingQty, 4.03); assert.strictEqual(ton.remainingCostUsd, 3.0225); assert.strictEqual(ton.receipts[0].price, 0.75);
    assert.strictEqual(mis.unpriced, 0); assert.strictEqual(mis.receipts[0].price, 8.27757184792248e-9); assert.strictEqual(mis.receipts[0].exact, false);   // no trade in that minute: the pool's last trade before the receive
    assert.strictEqual(mis.remainingQty, 1); assert.ok(/MISSION\/TON pool/.test(mis.receipts[0].source));
  } finally { globalThis.fetch = realFetch; }
}

// MISSION price = newest non-anomalous trade; empty trades fall back to the latest 1-minute candle; nothing = null
assert.deepStrictEqual(t.parseMissionTrades({ data: [{ attributes: { block_timestamp: "2026-12-10T06:15:44Z", to_token_address: t.MISSION_MASTER, price_to_in_usd: "8e-9" } }] }), { price: 8e-9, asOf: "2026-12-10T06:15:44.000Z" });
assert.strictEqual(t.parseMissionTrades({ data: [] }), null); assert.strictEqual(t.parseMissionTrades({}), null);
assert.deepStrictEqual(t.parseMissionCandle({ data: { attributes: { ohlcv_list: [[1796883300, 1, 1, 1, 8e-9, 1]] } } }), { price: 8e-9, asOf: "2026-12-10T06:15:00.000Z" });
assert.strictEqual(t.parseMissionCandle({}), null);
{
  const none = async (url) => (url.endsWith("/trades") ? { ok: true, status: 200, json: async () => ({ data: [] }) } : url.includes("/ohlcv/minute") ? { ok: true, status: 200, json: async () => ({ data: { attributes: { ohlcv_list: [[1796883300, 1, 1, 1, 8e-9, 1]] } } }) } : { ok: true, status: 200, json: async () => ({ data: { attributes: { reserve_in_usd: "0.24" } } }) });
  const m = await t.fetchMissionPrice(none);
  assert.strictEqual(m.price, 8e-9); assert.strictEqual(m.kind, "candle"); assert.strictEqual(m.asOf, "2026-12-10T06:15:00.000Z");
  const dead = await t.fetchMissionPrice(async () => { throw new Error("down"); });
  assert.strictEqual(dead.price, null);
}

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
assert.deepStrictEqual(bal, { ton: 1.5, mission: 0, babydoge: 1.5 });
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

// BabyDoge on TON (verified master): its jetton transfers are listed as BABYDOGE rows on chain "ton"; other jettons still ignored
{
  assert.strictEqual(t.tonRaw(t.BABYDOGE_TON_MASTER), "0:960e3e3d1c52274b04a4e3d780a38efa135601cb02e816e499e8e3b7c7b8e63f");
  const ev = [
    { event_id: "b1", timestamp: 1790000600, actions: [{ type: "JettonTransfer", status: "ok", JettonTransfer: { sender: { address: other }, recipient: { address: meRaw }, amount: "1000000000", jetton: { address: t.tonRaw(t.BABYDOGE_TON_MASTER), decimals: 9 } } }] },
    { event_id: "b2", timestamp: 1790000700, actions: [{ type: "JettonTransfer", status: "ok", JettonTransfer: { sender: { address: other }, recipient: { address: meRaw }, amount: "5364994436207376649067", jetton: { address: t.tonRaw(t.BABYDOGE_TON_MASTER), decimals: 9 } } }] },
  ];
  const br = t.rowsFromTonEvents({ address: me, events: ev, prices: {} });
  assert.deepStrictEqual(br.map((r) => [r.txHash, r.symbol, r.dir, r.chain]), [["b1", "BABYDOGE", "in", "ton"], ["b2", "BABYDOGE", "in", "ton"]]);
  assert.strictEqual(br[0].qty, 1); assert.ok(Math.abs(br[1].qty - 5364994436207.377) < 0.01); assert.ok(!br[0].dust, "TON dust rule is for TON only");
  const ac = t.rowsFromToncenterActions({ address: me, prices: {}, actions: [{ type: "jetton_transfer", success: true, trace_id: "sg", start_utime: 1790000600,
    details: { asset: t.tonRaw(t.BABYDOGE_TON_MASTER), amount: "2000000000", sender: other, receiver: meRaw } }] });
  assert.deepStrictEqual(ac.map((r) => [r.symbol, r.qty, r.dir]), [["BABYDOGE", 2, "in"]]);
  // view: babydoge = balance x the BabyDoge/TON pool's last trade; price errors stay out of the TON card's errors
  kvStore.clear();
  const fb = async (url) => {
    const ok = (j) => ({ ok: true, status: 200, json: async () => j });
    if (url.includes("geckoterminal.com") && url.includes(t.BABYDOGE_TON_POOL) && url.endsWith("/trades")) return ok({ data: [
      { attributes: { block_timestamp: "2026-12-10T13:31:47Z", kind: "buy", from_token_address: "EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c", to_token_address: t.BABYDOGE_TON_MASTER, price_from_in_usd: "0.754764", price_to_in_usd: "0.000000000173033413503772", is_anomalous: false } }] });
    if (url.includes("geckoterminal.com") && url.includes(t.BABYDOGE_TON_POOL)) return ok({ data: { attributes: { reserve_in_usd: "47879.51" } } });
    if (url.includes("toncenter.com") && url.includes("/jetton/wallets") && url.includes(t.BABYDOGE_TON_MASTER)) return ok({ jetton_wallets: [{ balance: "5364994436208376649067" }] });
    return f(url);
  };
  const vb = await t.readTonView(env, fb);
  assert.ok(Math.abs(vb.babydoge.qty - 5364994436208.377) < 0.01); assert.strictEqual(vb.babydoge.priceUsd, 1.73033413503772e-10);
  assert.strictEqual(vb.babydoge.valueUsd, 928.32); assert.strictEqual(vb.babydoge.priceAsOf, "2026-12-10T13:31:47.000Z"); assert.deepStrictEqual(vb.errors, []);
  kvStore.delete("wallet:ton-last");
  const vc = await t.readTonView(env, async (url) => (url.includes(t.BABYDOGE_TON_POOL) ? { ok: false, status: 429, json: async () => ({}) } : fb(url)));
  assert.strictEqual(vc.babydoge.priceUsd, 1.73033413503772e-10); assert.strictEqual(vc.babydoge.priceCached, true);   // last good price from KV
  kvStore.clear();
}
console.log("ok: ton.js mock checks passed");
