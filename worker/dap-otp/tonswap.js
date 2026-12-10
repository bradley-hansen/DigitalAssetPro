// $MISSION buys on TON through STON.fi (v2.2 router, MISSION/TON constant-product pool), paid with TON from Bradley's W5 wallet.
//
// Safety model (mirrors thorswap.js):
//  - Buy only. Pays TON, receives $MISSION into the SAME wallet (receiver and refund address are TON_ADDRESS). No TON or MISSION sends to other
//    addresses, no sell, no swap from here.
//  - Router, pool, router pTON wallet and the router's MISSION wallet are pinned; a quote that names anything else is refused.
//  - Every buy is an order request that waits for Bradley's approval (his yes in chat or a website 2FA approval for these exact fields).
//  - Same caps as every wallet trade: $25 per trade, $50 per day (cfg.maxTradeUsd / cfg.maxDailyUsd, shared spentToday).
//  - TON gas: the order sends offer + STON.fi's forward gas (gas_params.forward_gas, normally 0.3 TON; most comes back as excess) + pTON's 0.01 TON transfer
//    fee, and the wallet must keep TON_RESERVE (0.05 TON) on top for the network fee and to stay alive.
//  - Execute re-quotes; refuses if the fresh quote gives more than 2% fewer MISSION than the approved one.
//  - Signing key: Cloudflare secret TON_WALLET_MNEMONIC (24-word TON mnemonic, W5 v5r1, workchain 0, same as tools/new-ton-wallet.js). It is only read
//    inside signSwap(); presence elsewhere is checked with `"TON_WALLET_MNEMONIC" in env` only (never reads it). The address derived from it must equal TON_ADDRESS or nothing is signed.
//    The seed and key are never logged, stored or returned.
import { Address, beginCell, internal, external, storeMessage, SendMode, WalletContractV5R1, mnemonicToPrivateKey, mnemonicValidate, DEX, pTON } from "./ton-lite.js";
import { TON_ADDRESS, MISSION_MASTER, MISSION_POOL, MISSION_DECIMALS, TON_TX_URL, fetchTonPrice, fetchTonBalances } from "./ton.js";

export const STON = {
  api: "https://api.ston.fi/v1",
  router: "EQByADL5Ra2dldrMSBctgfSm2X2W1P61NVW2RYDb8eJNJGx6",          // STON.fi v2.2 ConstantProduct router
  ptonMaster: "EQBnGWMCf3-FZZq1W4IWcWiGAc3PHuZ0_H-7sad2oY00o83S",      // pTON v2.1
  ptonWallet: "EQBzIe_KYGrezmSS3ua9buM0P8vzEnMFDrsv1prFnwP43hFk",      // the router's pTON wallet (offer side)
  askWallet: "EQAzLk9mEV0W8DeRMEyHTfyBFHXEl7fB1fAVTJEavP2AVupX",       // the router's MISSION jetton wallet (ask side)
  pool: MISSION_POOL,
};
export const TON_RESERVE = 0.05;           // TON left in the wallet after the buy (network fee + keep the account alive)
export const MAX_FORWARD_GAS = 0.5;        // refuse a quote that asks for more forward gas than this
export const PTON_TRANSFER_GAS = 0.01;     // pTON v2.1 tonTransfer gas constant (checked against the SDK in tests)
export const QUOTE_WORSE_MAX = 0.02;       // execute refuses a fresh quote > 2% worse than approved
export const HIGH_IMPACT = 0.05;           // warn above 5% price impact
const TONCENTER2 = "https://toncenter.com/api/v2";
const NANO = 1e9;
const r2 = (x) => Math.round(x * 100) / 100;
const same = (a, b) => { try { return Address.parse(a).equals(Address.parse(b)); } catch { return false; } };

/** Presence only: never reads the value. */
export function tonKeyPresent(env) { return !!env && typeof env === "object" && "TON_WALLET_MNEMONIC" in env; }
export function tonBuyState(env) {
  return tonKeyPresent(env) ? { ready: true, message: null } : { ready: false, reason: "ton_key_missing", message: "The TON key isn't added yet, so $MISSION buys are off." };
}

async function getJson(url, fetchImpl, init) {
  const r = await fetchImpl(url, { ...(init || {}), headers: { accept: "application/json", ...((init && init.headers) || {}) } });
  if (!r.ok) { const e = new Error("http_" + r.status); e.status = r.status; throw e; }
  return r.json();
}

// {kind:"stonfi", symbol:"MISSION", side:"buy", amountType:"dollars", amount}
export function validateTonBuyOrder(b, cfg) {
  if (String(b.symbol || "").toUpperCase() !== "MISSION") return { error: "invalid_symbol", allowed: ["MISSION"] };
  if (String(b.side || "buy").toLowerCase() !== "buy") return { error: "invalid_side", allowed: ["buy"] };
  if (String(b.amountType || "dollars").toLowerCase() !== "dollars") return { error: "invalid_amount_type" };
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0 || !/^\d+(\.\d{1,2})?$/.test(String(b.amount))) return { error: "invalid_amount" };
  if (amount < 1) return { error: "amount_too_small", min: 1 };
  if (amount > cfg.maxTradeUsd) return { error: "exceeds_trade_cap", max: cfg.maxTradeUsd };
  const note = b.note ? String(b.note).replace(/[\u0000-\u001f]/g, " ").slice(0, 280) : "";
  return { order: { symbol: "MISSION", side: "buy", kind: "stonfi", chain: "ton", amountType: "dollars", amount, fromAsset: "TON", note } };
}

/** STON.fi read-only simulation for offerNano TON -> MISSION. Throws on pin mismatch. */
export async function simulate(offerNano, slippage, fetchImpl = fetch) {
  const u = `${STON.api}/swap/simulate?offer_address=${STON.ptonMaster}&ask_address=${MISSION_MASTER}&units=${offerNano}&slippage_tolerance=${slippage}&dex_v2=true`;
  const d = await getJson(u, fetchImpl, { method: "POST" });
  if (!same(d.router_address, STON.router)) throw new Error("router_mismatch");
  if (!same(d.pool_address, STON.pool)) throw new Error("pool_mismatch");
  if (d.offer_jetton_wallet && !same(d.offer_jetton_wallet, STON.ptonWallet)) throw new Error("offer_wallet_mismatch");
  if (d.ask_jetton_wallet && !same(d.ask_jetton_wallet, STON.askWallet)) throw new Error("ask_wallet_mismatch");
  const forward = Number((d.gas_params && d.gas_params.forward_gas) || 300000000) / NANO;
  return {
    offerNano: String(offerNano), askUnits: String(d.ask_units), minAskUnits: String(d.min_ask_units),
    priceImpact: Number(d.price_impact), feeUnits: String(d.fee_units || "0"), swapRate: Number(d.swap_rate),
    forwardGasTon: forward, estGasTon: Number((d.gas_params && d.gas_params.estimated_gas_consumption) || 0) / NANO,
  };
}

// TonAPI/toncenter rate-limit shared Worker IPs now and then: up to 3 tries (0.7s, 1.5s apart) before saying the balance is unavailable.
async function readBalances(fetchImpl, waits = [700, 1500]) {
  let last = { ton: null, mission: null };
  for (let i = 0; i <= waits.length; i++) {
    try { last = await fetchTonBalances(TON_ADDRESS, fetchImpl); if (last.ton != null && last.mission != null) return last; } catch { /* retry */ }
    if (i < waits.length) await new Promise((r) => setTimeout(r, waits[i]));
  }
  return last;
}

/** Quote + every check for an order (or a quote-only request). -> {ok, problems, plan} */
export async function planTonBuy(env, cfg, o, spentTodayUsd, fetchImpl = fetch) {
  const problems = [];
  const [px, bal] = await Promise.all([fetchTonPrice(fetchImpl), readBalances(fetchImpl)]);
  if (!px.price) throw new Error("ton_price_unavailable");
  const usd = Number(o.amount);
  const offerNano = BigInt(Math.floor((usd / px.price) * NANO));
  const q = await simulate(offerNano, (cfg.slippagePct || 3) / 100, fetchImpl);
  const offerTon = Number(offerNano) / NANO;
  const sendTon = offerTon + q.forwardGasTon + PTON_TRANSFER_GAS;
  const needTon = sendTon + TON_RESERVE;
  const expected = Number(BigInt(q.askUnits)) / 10 ** MISSION_DECIMALS;
  const minOut = Number(BigInt(q.minAskUnits)) / 10 ** MISSION_DECIMALS;
  // what that MISSION would be worth at the pool's pre-trade price (swap_rate is the average rate of THIS trade, so use spot from impact)
  const avgUsdPerMission = expected > 0 ? usd / expected : null;
  const spotUsdPerMission = avgUsdPerMission != null && q.priceImpact < 1 ? avgUsdPerMission * (1 - q.priceImpact) : null;
  const worthAtSpotUsd = spotUsdPerMission != null ? r2(expected * spotUsdPerMission) : null;
  const warnings = [];
  if (q.priceImpact >= HIGH_IMPACT) warnings.push(`Price impact ${(q.priceImpact * 100).toFixed(1)}%: the MISSION/TON pool is tiny, so this buy moves the price a lot. You'd pay $${usd.toFixed(2)} for MISSION worth about $${worthAtSpotUsd ?? "?"} at the price before the trade.`);
  warnings.push("Thin pool: the amount you get can change between quote and execution; the order refuses to execute if it would get more than 2% fewer MISSION than the quote you approved, and STON.fi refunds the TON if the pool can't give the minimum.");
  if (q.forwardGasTon > MAX_FORWARD_GAS) problems.push({ error: "forward_gas_too_high", forwardGasTon: q.forwardGasTon });
  if (usd > cfg.maxTradeUsd) problems.push({ error: "exceeds_trade_cap", max: cfg.maxTradeUsd });
  if (spentTodayUsd + usd > cfg.maxDailyUsd) problems.push({ error: "exceeds_daily_cap", max: cfg.maxDailyUsd, spentTodayUsd });
  if (bal.ton == null) problems.push({ error: "ton_balance_unavailable" });
  else if (bal.ton < needTon) problems.push({ error: "insufficient_ton", haveTon: bal.ton, needTon: Number(needTon.toFixed(4)) });
  if (!(BigInt(q.askUnits) > 0n)) problems.push({ error: "no_output" });
  const plan = {
    usdEstimate: r2(usd), tonPrice: px.price, tonPriceSource: px.source, balances: { ton: bal.ton, mission: bal.mission },
    quote: { venue: "STON.fi v2", router: STON.router, pool: STON.pool, offerTon, offerNano: q.offerNano, expectedMission: expected, minMission: minOut, askUnits: q.askUnits, minAskUnits: q.minAskUnits,
      priceImpact: q.priceImpact, slippagePct: cfg.slippagePct || 3, avgUsdPerMission, spotUsdPerMission, worthAtSpotUsd },
    gasEstimate: { forwardGasTon: q.forwardGasTon, ptonTransferTon: PTON_TRANSFER_GAS, sendTon: Number(sendTon.toFixed(4)), reserveTon: TON_RESERVE, needTon: Number(needTon.toFixed(4)), estGasTon: q.estGasTon,
      note: `Sends ${sendTon.toFixed(3)} TON (offer + ${q.forwardGasTon} TON forward gas + ${PTON_TRANSFER_GAS} pTON fee); unused forward gas comes back. Keeps ${TON_RESERVE} TON in the wallet.` },
    warnings,
  };
  return { ok: problems.length === 0, problems, plan };
}

export const snap = (plan) => ({ at: new Date().toISOString(), offerNano: plan.quote.offerNano, askUnits: plan.quote.askUnits, minAskUnits: plan.quote.minAskUnits, priceImpact: plan.quote.priceImpact, tonPrice: plan.tonPrice });
export function compareTonQuote(fresh, approved) {
  if (!approved || !approved.askUnits) return [];
  const a = Number(BigInt(approved.askUnits)), f = Number(BigInt(fresh.quote.askUnits));
  return f < a * (1 - QUOTE_WORSE_MAX) ? [{ error: "quote_worse_than_approved", approvedMission: a / 10 ** MISSION_DECIMALS, freshMission: f / 10 ** MISSION_DECIMALS }] : [];
}

// Provider stand-in for the SDK: both wallet addresses are passed explicitly, so building the swap message needs no chain reads.
const NO_CHAIN = { open(c) { return new Proxy(c, { get(t, k) { const v = t[k]; return typeof v === "function" && /^get/.test(String(k)) ? (...a) => v.call(t, NO_CHAIN, ...a) : v; } }); } };

/** The STON.fi swap message (to the router's pTON wallet) for this plan. Pure. */
export async function swapMessage(plan, queryId) {
  const router = DEX.v2_2.Router.CPI.create(STON.router);
  const proxyTon = pTON.v2_1.create(STON.ptonMaster);
  const tx = await router.getSwapTonToJettonTxParams(NO_CHAIN, {
    userWalletAddress: TON_ADDRESS, receiverAddress: TON_ADDRESS, refundAddress: TON_ADDRESS, excessesAddress: TON_ADDRESS,
    proxyTon, offerJettonWalletAddress: STON.ptonWallet, askJettonAddress: MISSION_MASTER, askJettonWalletAddress: STON.askWallet,
    offerAmount: BigInt(plan.quote.offerNano), minAskAmount: BigInt(plan.quote.minAskUnits),
    forwardGasAmount: BigInt(Math.round(plan.gasEstimate.forwardGasTon * NANO)), queryId: queryId ?? Date.now(),
  });
  if (!same(tx.to.toString(), STON.ptonWallet)) throw new Error("swap_destination_mismatch");
  const max = BigInt(plan.quote.offerNano) + BigInt(Math.round((MAX_FORWARD_GAS + PTON_TRANSFER_GAS) * NANO));
  if (BigInt(tx.value) > max) throw new Error("swap_value_too_high");
  return tx;
}

/** Signs the external message. The only place TON_WALLET_MNEMONIC is read. -> {boc, address} (never the seed or key) */
export async function signSwap(env, tx, seqno, needInit, expectAddress = TON_ADDRESS) {
  if (!tonKeyPresent(env)) throw new Error("ton_key_missing");
  const words = String(env.TON_WALLET_MNEMONIC).trim().split(/\s+/);
  if (words.length !== 24 || !(await mnemonicValidate(words))) throw new Error("ton_key_invalid");
  const kp = await mnemonicToPrivateKey(words);
  const wallet = WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey });
  if (!wallet.address.equals(Address.parse(expectAddress))) throw new Error("ton_key_mismatch");
  const body = wallet.createTransfer({ seqno, secretKey: kp.secretKey, sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
    messages: [internal({ to: tx.to, value: tx.value, body: tx.body, bounce: true })] });
  kp.secretKey.fill(0);
  const ext = external({ to: wallet.address, init: needInit ? wallet.init : undefined, body });
  return { boc: beginCell().store(storeMessage(ext)).endCell().toBoc().toString("base64"), address: wallet.address.toString({ bounceable: false }) };
}

async function walletState(fetchImpl) {
  const st = await getJson(`${TONCENTER2}/getAddressState?address=${TON_ADDRESS}`, fetchImpl);
  const state = st && st.result;
  if (state !== "active") return { state, seqno: 0 };
  const g = await getJson(`${TONCENTER2}/runGetMethod`, fetchImpl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: TON_ADDRESS, method: "seqno", stack: [] }) });
  const v = g && g.result && g.result.stack && g.result.stack[0];
  return { state, seqno: v ? Number(BigInt(v[1])) : 0 };
}

/** Execute an approved order. helpers: {saveOrder, setStatus, spentToday, approvalStatus, markApprovalUsed}. -> [body, status] */
export async function executeTonBuy(env, cfg, o, list, viaWeb, h, fetchImpl = fetch, expectAddress = TON_ADDRESS) {
  if (o.status === "confirmed" || o.status === "failed" || o.status === "submitted") return [{ ok: o.status !== "failed", idempotent: true, order: o }, 200];
  if (o.status !== "awaiting_approval" && o.status !== "approved") return [{ error: "not_executable", status: o.status }, 409];
  if (!tonKeyPresent(env)) return [{ error: "ton_key_missing", message: tonBuyState(env).message }, 409];
  if (viaWeb) { const ap = await h.approvalStatus("wallet", o); if (!ap.valid) return [{ error: "approval_invalid", reason: ap.reason }, 403]; }
  const lockKey = "wallet:exec:" + o.id;
  if (await env.OTP_KV.get(lockKey)) return [{ error: "in_progress" }, 409];
  await env.OTP_KV.put(lockKey, "1", { expirationTtl: 90 });
  try {
    const pr = await planTonBuy(env, cfg, o, h.spentToday(list), fetchImpl);
    pr.problems.push(...compareTonQuote(pr.plan, (o.stonfi && o.stonfi.approvedQuote) || (o.stonfi && o.stonfi.createdQuote)));
    if (pr.problems.length) {
      h.setStatus(o, "rejected", "Pre-check failed: " + pr.problems.map((p) => p.error).join(", "));
      await h.saveOrder(env, o);
      return [{ error: "precheck_failed", problems: pr.problems, order: o }, 400];
    }
    const tx = await swapMessage(pr.plan);
    const ws = await walletState(fetchImpl);
    const signed = await signSwap(env, tx, ws.seqno, ws.state !== "active", expectAddress);
    o.usdEstimate = pr.plan.usdEstimate; o.quote = pr.plan.quote; o.gasEstimate = pr.plan.gasEstimate;
    o.stonfi = { ...(o.stonfi || {}), executedQuote: snap(pr.plan), missionBefore: pr.plan.balances.mission, seqno: ws.seqno };
    o.executedAt = new Date().toISOString();
    h.markApprovalUsed(o, "execute");
    h.setStatus(o, "executing", viaWeb ? "Approved on the website (2FA)" : "Approved in chat");
    await h.saveOrder(env, o);
    const sent = await getJson(`${TONCENTER2}/sendBocReturnHash`, fetchImpl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ boc: signed.boc }) });
    const hash = sent && sent.result && sent.result.hash;
    o.txs = [...(o.txs || []), { chain: "ton", hash: hash || null, status: "sent", at: new Date().toISOString(), url: hash ? TON_TX_URL + [...atob(hash.replace(/-/g, "+").replace(/_/g, "/"))].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("") : null }];
    h.setStatus(o, "submitted", "Sent to STON.fi; waiting for MISSION to arrive (or the TON refund).");
    await h.saveOrder(env, o);
    return [{ ok: true, order: o }, 200];
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 160);
    const sent = (o.txs || []).some((x) => x.status === "sent");
    if (!sent) h.setStatus(o, "failed", msg); else o.message = msg;
    await h.saveOrder(env, o);
    return [{ error: "execute_failed", message: msg, order: o }, 502];
  } finally { await env.OTP_KV.delete(lockKey); }
}

/** Settles a submitted buy by watching the MISSION balance. */
export async function settleTonBuy(o, h, env, fetchImpl = fetch) {
  if (o.status !== "submitted") return o;
  const bal = await fetchTonBalances(TON_ADDRESS, fetchImpl).catch(() => null);
  const b0 = o.stonfi && o.stonfi.missionBefore;
  if (b0 == null) { o.message = "Sent. The MISSION balance before the buy wasn't readable, so check the tx link to confirm."; await h.saveOrder(env, o); return o; }
  const before = Number(b0);
  const minOut = Number(BigInt((o.quote && o.quote.minAskUnits) || "0")) / 10 ** MISSION_DECIMALS;
  if (bal && bal.mission != null && bal.mission - before >= minOut * 0.999) {
    o.filledQty = bal.mission - before;
    h.setStatus(o, "confirmed", `Received ${o.filledQty} MISSION.`);
    await h.saveOrder(env, o);
  } else if (Date.now() - Date.parse(o.executedAt) > 15 * 60 * 1000) {
    o.message = "No MISSION after 15 minutes: STON.fi likely refunded the TON (check the tx link).";
    await h.saveOrder(env, o);
  }
  return o;
}
