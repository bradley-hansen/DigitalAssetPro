// Mock-only checks for worker/dap-otp/tonswap.js ($MISSION buy on STON.fi). No network (every fetch is mocked and unknown URLs throw), no real seed
// (the published @ton/crypto test vector), never sends a transaction:  node tools/test-tonswap.mjs
import assert from "node:assert";
import * as s from "../worker/dap-otp/tonswap.js";
import { pTON, DEX, WalletContractV5R1, mnemonicToPrivateKey, Cell, Address } from "../worker/dap-otp/ton-lite.js";
import { TON_ADDRESS, MISSION_MASTER } from "../worker/dap-otp/ton.js";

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
assert.match(o.txs[0].url, /^https:\/\/tonviewer.com\/transaction\/abcdef1234567890$/);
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
