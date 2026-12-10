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
import { TON_ADDRESS, MISSION_MASTER, MISSION_POOL, MISSION_DECIMALS, TON_TX_URL, fetchTonPrice, fetchTonBalances, fetchTonBalanceRobust, fetchMissionBalanceRobust, recentTonBalance, clearTonBalanceCache } from "./ton.js";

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

// Reads before anything is signed or broadcast retry on 429 / 5xx / network errors: TonAPI, toncenter and STON.fi rate-limit the Worker's shared IPs now and then.
// 5 attempts per read (0.5s, 1.2s, 2.5s, 4s apart; a Retry-After up to 5s is honored), each with its own 6s timeout. NEVER used for the broadcast (sendBocReturnHash).
export const retry = { waits: [500, 1200, 2500, 4000], timeoutMs: 6000, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
export function isTransient(e) {
  if (!e) return false;
  if (e.transient) return true;
  if (e.status === 429 || e.status >= 500) return true;
  if (e.status) return false;
  return e.name === "TypeError" || e.name === "TimeoutError" || e.name === "AbortError" || /fetch failed|network|timed? ?out|aborted|ton_price_unavailable/i.test(String(e.message || e));
}
async function getJsonRetry(url, fetchImpl, init, step, waits = retry.waits) {
  let last;
  for (let i = 0; i <= waits.length; i++) {
    let wait = waits[i];
    try {
      const withTimeout = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { ...(init || {}), signal: AbortSignal.timeout(retry.timeoutMs) } : init;
      const r = await fetchImpl(url, { ...(withTimeout || {}), headers: { accept: "application/json", ...((init && init.headers) || {}) } });
      if (!r.ok) {
        const e = new Error("http_" + r.status); e.status = r.status;
        const ra = Number(r.headers && r.headers.get && r.headers.get("retry-after"));
        if (Number.isFinite(ra) && ra > 0 && ra <= 5 && wait != null) wait = Math.max(wait, ra * 1000);
        throw e;
      }
      return await r.json();
    } catch (e) {
      last = e;
      if (!e.step) e.step = step;
      if (!isTransient(e) || wait == null) break;
      await retry.sleep(wait);
    }
  }
  throw last;
}
// plain words for what was being read when it failed
export const STEP_TEXT = { "stonfi-simulate": "the STON.fi quote service", "ton-price": "the TON price service", "ton-balance": "the TON balance service", "wallet-state": "the TON wallet-status service (toncenter)", "wallet-seqno": "the TON wallet-status service (toncenter)" };
export function transientMessage(e, auto) {
  const code = e && e.status ? ` (HTTP ${e.status})` : "";
  const what = STEP_TEXT[e && e.step] || "a TON data service";
  return `${what[0].toUpperCase()}${what.slice(1)} was busy or rate limited${code} before anything was signed or sent. Nothing was sent and no TON moved. Your approval stays valid until it expires; ${auto ? "the buy is retrying automatically." : "the buy will be retried."}`;
}

// ---- automatic retry of a deferred, website-approved buy (Durable Object alarm; see guard.js) ----
// After a transient failure BEFORE signing, the Worker retries the same order by itself: up to RETRY_MAX more runs, 20s / 60s / 2min / 4min apart, only while the
// website approval is still valid and unused. If it never goes through, one last alarm at the approval's expiry marks the order "didn't go through" (nothing was sent).
// Every guard lives in executeTonBuy and still applies to each run (KV lock, approval marked used right before the broadcast, 2% quote check, caps, address pin).
// A signed buy that every broadcast route refused (chain confirmed unchanged) is also retried here, with its pinned seqno; see "broadcast of the ONE signed message".
export const RETRY_DELAYS_MS = [20000, 60000, 120000, 240000];
export const RETRY_MAX = RETRY_DELAYS_MS.length;
export const RETRY_RUNS_CAP = 12;            // hard cap on alarm runs per order (counts the short in_progress waits too)
export const EXPIRED_MESSAGE = "Didn't go through: the TON data services stayed busy or rate limited until your approval expired. Nothing was sent and no TON moved. Request the buy again.";
/** Next alarm for a deferred order: a retry while attempts and approval time remain, otherwise the expiry check. -> {at, kind} or null (no valid approval) */
export function nextRetry(o, now = Date.now()) {
  const ap = o && o.approval;
  if (!ap || !ap.expiresAt || (ap.usedAt && !isResumable(o))) return null;
  const expires = Date.parse(ap.expiresAt);
  const n = (o.execution && o.execution.autoRetries) || 0;
  if (n < RETRY_MAX && now + RETRY_DELAYS_MS[n] < expires - 15000) return { at: now + RETRY_DELAYS_MS[n], kind: "retry" };
  return { at: Math.max(now + 1000, expires + 2000), kind: "expire" };
}
/** Asks the order's own Durable Object instance to wake at `at` and run runTonRetry. Never throws. -> true when scheduled */
export async function scheduleTonRetry(env, orderId, at, kind) {
  try {
    if (!env || !env.GEMINI_GUARD || !env.GEMINI_GUARD.idFromName) return false;
    const stub = env.GEMINI_GUARD.get(env.GEMINI_GUARD.idFromName("ton-retry:" + orderId));
    const r = await stub.fetch("https://guard/ton-retry", { method: "POST", body: JSON.stringify({ op: "ton_retry_schedule", orderId, at, kind }) });
    return r.ok;
  } catch { return false; }
}
/**
 * Runs when the alarm fires. deps: {loadConfig, loadList, helpers (executeTonBuy's), fetchImpl?, now?}. -> {done, reason?}
 * Re-checks everything from the stored order: nothing is trusted from the alarm payload except the order id.
 */
export async function runTonRetry(env, orderId, kind, runs, deps) {
  const now = (deps.now || Date.now)();
  const h = deps.helpers;
  const list = await deps.loadList(env);
  const o = list.find((x) => x.id === orderId);
  if (o && o.kind === "stonfi" && o.status === "checking") return checkBroadcast(env, o, h, deps.fetchImpl || fetch, now, runs);   // reads only: never signs or sends
  if (!o || o.kind !== "stonfi" || (o.status !== "awaiting_approval" && o.status !== "approved")) return { done: true, reason: "not_pending" };
  if (!o.approval || (o.approval.usedAt && !isResumable(o))) return { done: true, reason: "no_unused_approval" };
  const st = await approvalForRun(h, o, now);
  if (!st.valid) {
    if (st.reason !== "expired") return { done: true, reason: st.reason };   // revoked / changed / used: nothing more to do
    if (isResumable(o)) {
      // a signed-but-refused buy: only call it "didn't go through" once the chain shows the seqno unchanged AND the signed message's valid-until has passed
      const c = await chainCheck(o.execution.unsent, fetchImpl0(deps));
      if (c.state === "moved") { await markWentOut(env, o, h, o.execution.unsent); return { done: true, reason: "went_out" }; }
      if (c.state !== "unchanged" || now / 1000 <= o.execution.unsent.validUntil + 10) {
        if (runs < RETRY_RUNS_CAP) await h.scheduleRetry(o, Math.max(now + 30000, (o.execution.unsent.validUntil + 15) * 1000), "expire");
        return { done: false, reason: "expire_unconfirmed" };
      }
      o.execution = { ...(o.execution || {}), final: "expired", nextRetryAt: null, nextKind: null };
      h.setStatus(o, "failed", NOT_SENT_EXPIRED_MESSAGE);
      await h.saveOrder(env, o);
      return { done: true, reason: "expired" };
    }
    o.execution = { ...(o.execution || {}), final: "expired" };
    h.setStatus(o, "failed", EXPIRED_MESSAGE);
    await h.saveOrder(env, o);
    return { done: true, reason: "expired" };
  }
  if (runs >= RETRY_RUNS_CAP) return { done: true, reason: "run_cap" };
  if (kind === "expire") { await h.scheduleRetry(o, Date.parse(o.approval.expiresAt) + 2000, "expire"); return { done: false, reason: "not_expired_yet" }; }   // woke early: look again just after the expiry
  // (nothing is saved before executeTonBuy runs: it saves the order itself on every path, so a stale copy can never overwrite a concurrent execution)
  o.execution = { ...(o.execution || {}), autoRetries: ((o.execution && o.execution.autoRetries) || 0) + 1 };
  const cfg = await deps.loadConfig(env);
  const [res, status] = await executeTonBuy(env, cfg, o, list, true, h, deps.fetchImpl || fetch, deps.expectAddress);
  if (status === 409 && res.error === "in_progress") { await h.scheduleRetry(o, now + 15000, "retry"); return { done: false, reason: "in_progress" }; }
  if (status === 503 && res.error === "temporarily_unavailable") return { done: false, reason: "deferred_again" };   // executeTonBuy already scheduled the next alarm
  return { done: true, reason: res.error || "executed", status };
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
  const d = await getJsonRetry(u, fetchImpl, { method: "POST" }, "stonfi-simulate");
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

// TonAPI/toncenter rate-limit shared Worker IPs now and then. The TON balance is read with backoff and falls back between TonAPI, toncenter v3 and toncenter v2
// (fetchTonBalanceRobust); BabyDoge is never read here. opts.allowCached (request creation and quotes ONLY, never execution): if every live read still fails, a live
// read made at most 30 seconds ago stands in, flagged cached, so a transient outage can't block a request. The execution pre-check re-reads live and never uses it.
async function readBalances(fetchImpl, opts = {}) {
  const live = await fetchTonBalanceRobust(TON_ADDRESS, fetchImpl, opts.waits ? { waits: opts.waits } : undefined);
  let ton = live.ton, cached = false, cachedAgeSec = null;
  if (ton == null && opts.allowCached) {
    const c = recentTonBalance();
    if (c) { ton = c.ton; cached = true; cachedAgeSec = Math.round(c.ageMs / 1000); }
  }
  const mission = await fetchMissionBalanceRobust(TON_ADDRESS, fetchImpl, { waits: opts.allowCached ? [] : (opts.missionWaits || [900, 1800]) });
  return { ton, mission, cached, cachedAgeSec, source: live.source || null };
}

/** Quote + every check for an order (or a quote-only request). -> {ok, problems, plan} */
export async function planTonBuy(env, cfg, o, spentTodayUsd, fetchImpl = fetch, opts = {}) {
  const problems = [];
  const [px, bal] = await Promise.all([fetchTonPrice(fetchImpl), readBalances(fetchImpl, opts)]);
  if (!px.price) { const e = new Error("ton_price_unavailable"); e.transient = true; e.step = "ton-price"; throw e; }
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
    usdEstimate: r2(usd), tonPrice: px.price, tonPriceSource: px.source, balances: { ton: bal.ton, mission: bal.mission, ...(bal.cached ? { cached: true, cachedAgeSec: bal.cachedAgeSec } : {}) },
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
export async function signSwap(env, tx, seqno, needInit, expectAddress = TON_ADDRESS, validUntil = Math.floor(Date.now() / 1000) + SIGN_TTL_SEC) {
  if (!tonKeyPresent(env)) throw new Error("ton_key_missing");
  const words = String(env.TON_WALLET_MNEMONIC).trim().split(/\s+/);
  if (words.length !== 24 || !(await mnemonicValidate(words))) throw new Error("ton_key_invalid");
  const kp = await mnemonicToPrivateKey(words);
  const wallet = WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey });
  if (!wallet.address.equals(Address.parse(expectAddress))) throw new Error("ton_key_mismatch");
  const body = wallet.createTransfer({ seqno, timeout: validUntil, secretKey: kp.secretKey, sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
    messages: [internal({ to: tx.to, value: tx.value, body: tx.body, bounce: true })] });
  kp.secretKey.fill(0);
  const ext = external({ to: wallet.address, init: needInit ? wallet.init : undefined, body });
  const cell = beginCell().store(storeMessage(ext)).endCell();
  return { boc: cell.toBoc().toString("base64"), msgHash: cell.hash().toString("hex"), seqno, needInit: !!needInit, validUntil, address: wallet.address.toString({ bounceable: false }) };
}

// Wallet state + seqno. toncenter v2 (keyless: ~1 request/second per IP, shared by every Worker) first with retries; if it stays rate limited, TonAPI answers the same
// two questions (account status, wallet seqno). Reads only.
async function walletStateToncenter(fetchImpl, waits = retry.waits) {
  const st = await getJsonRetry(`${TONCENTER2}/getAddressState?address=${TON_ADDRESS}`, fetchImpl, undefined, "wallet-state", waits);
  const state = st && st.result;
  if (state !== "active") return { state, seqno: 0 };
  const g = await getJsonRetry(`${TONCENTER2}/runGetMethod`, fetchImpl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: TON_ADDRESS, method: "seqno", stack: [] }) }, "wallet-seqno", waits);
  const v = g && g.result && g.result.stack && g.result.stack[0];
  return { state, seqno: v ? Number(BigInt(v[1])) : 0 };
}
async function walletStateTonapi(fetchImpl) {
  const a = await getJsonRetry(`https://tonapi.io/v2/accounts/${TON_ADDRESS}`, fetchImpl, undefined, "wallet-state");
  const state = a && a.status === "uninit" ? "uninitialized" : a && a.status;
  if (state !== "active") return { state, seqno: 0 };
  const g = await getJsonRetry(`https://tonapi.io/v2/wallet/${TON_ADDRESS}/seqno`, fetchImpl, undefined, "wallet-seqno");
  if (!g || !Number.isInteger(g.seqno) || g.seqno < 0) throw new Error("seqno_unreadable");
  return { state, seqno: g.seqno };
}
async function walletState(fetchImpl) {
  try { return await walletStateToncenter(fetchImpl); }
  catch (e) {
    if (!isTransient(e)) throw e;
    try { return await walletStateTonapi(fetchImpl); } catch (e2) { throw isTransient(e2) ? e2 : e; }
  }
}

// ---- broadcast of the ONE signed message (single-send guarantee) ----
// The signed W5 message carries the wallet seqno and a valid-until time (SIGN_TTL_SEC). The wallet applies at most one message per seqno, so the same signed message
// can never move TON twice, and once an order has been signed its seqno is PINNED: a later re-signed message for that order reuses the same seqno (never a fresh one),
// so at most one of its messages can ever be applied, and if the wallet's seqno has moved the order is treated as sent and is never signed again.
//  - toncenter sendBocReturnHash first. A clear refusal (HTTP 429 / 503, or another 4xx except 408) means the message was not accepted. Before every further try
//    (TonAPI POST /v2/blockchain/message, then toncenter again, spaced 1.5s / 3s / 5s) the chain is checked: wallet seqno still the signed one and no outgoing
//    transaction since signing. If that can't be confirmed nothing more is sent and the order becomes "checking".
//  - An ambiguous answer (timeout, network error, 408, 5xx other than 503) is never resent: the order becomes "checking" and the chain is read again later.
//  - Every route refused and the chain unchanged: the order goes back to "approved" with execution.unsent (the pinned seqno) and the Durable Object retry runs it
//    again while the website approval lasts (the approval is already marked used; it counts again ONLY for this signed-but-provably-not-broadcast case).
export const SIGN_TTL_SEC = 60;
export const BCAST = { routes: ["toncenter", "tonapi", "toncenter", "tonapi"], waits: [0, 1500, 3000, 5000], timeoutMs: 8000, checkWaits: [600, 1500], checkDelaysMs: [20000, 30000, 60000, 120000, 240000] };
const TONAPI2 = "https://tonapi.io/v2";
const TONCENTER3 = "https://toncenter.com/api/v3";
const WALLET_URL = "https://tonviewer.com/" + TON_ADDRESS;
const fetchImpl0 = (deps) => (deps && deps.fetchImpl) || fetch;
export const isRefusal = (st) => st === 429 || st === 503 || (st >= 400 && st < 500 && st !== 408);
export const UNSENT_FINAL_MESSAGE = "Didn't go through: the TON network stayed busy and never accepted the buy before your approval expired. Nothing was sent and no TON moved. Request the buy again.";
export const CHECKING_MESSAGE = "Your approved buy was signed, but the TON network's answer was unclear, so it is NOT being sent again. Checking the TON wallet to see whether it went out. Please don't request it again yet.";
const NOT_SENT_EXPIRED_MESSAGE = UNSENT_FINAL_MESSAGE;
function unsentMessage(code, auto) {
  const c = code && /^http_\d{3}$/.test(code) ? ` (HTTP ${code.slice(5)})` : "";
  return `The TON network was busy${c} and didn't accept the buy, so nothing was sent and no TON moved. Your 2FA approval still counts: ${auto ? "the buy is retrying automatically while your approval lasts." : "the buy will be retried."}`;
}

/** One broadcast call. -> {route, ok, hash} | {route, refused, code} | {route, ambiguous, code}. Never retries by itself. */
async function postBoc(route, boc, fetchImpl) {
  const url = route === "tonapi" ? `${TONAPI2}/blockchain/message` : `${TONCENTER2}/sendBocReturnHash`;
  const init = { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ boc }) };
  if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) init.signal = AbortSignal.timeout(BCAST.timeoutMs);
  let r;
  try { r = await fetchImpl(url, init); }
  catch (e) { return { route, ambiguous: true, code: e && (e.name === "TimeoutError" || e.name === "AbortError") ? "timeout" : "network" }; }
  if (r.ok) {
    let d = null; try { d = await r.json(); } catch { d = null; }   // TonAPI answers 200 with an empty body
    if (route === "toncenter" && d && d.ok === false) return { route, ambiguous: true, code: "toncenter_not_ok" };
    return { route, ok: true, hash: (route === "toncenter" && d && d.result && d.result.hash) || null };
  }
  if (isRefusal(r.status)) return { route, refused: true, code: "http_" + r.status };
  return { route, ambiguous: true, code: "http_" + r.status };
}

// Wallet status + seqno for the chain checks around a broadcast: TonAPI first (toncenter is the host that rate-limits), toncenter v2 as the fallback, short backoff.
async function walletStateQuick(fetchImpl) {
  const w = BCAST.checkWaits;
  try {
    const a = await getJsonRetry(`${TONAPI2}/accounts/${TON_ADDRESS}`, fetchImpl, undefined, "wallet-state", w);
    const state = a && (a.status === "uninit" || a.status === "nonexist") ? "uninitialized" : a && a.status;
    if (!state) throw new Error("state_unreadable");
    if (state !== "active") return { state, seqno: 0 };
    const g = await getJsonRetry(`${TONAPI2}/wallet/${TON_ADDRESS}/seqno`, fetchImpl, undefined, "wallet-seqno", w);
    if (!g || !Number.isInteger(g.seqno) || g.seqno < 0) throw new Error("seqno_unreadable");
    return { state, seqno: g.seqno };
  } catch {
    return walletStateToncenter(fetchImpl, w);
  }
}
// Any transaction of the wallet since `sinceSec` that sent something out (an external in-message or any out-message). Throws when it can't be read in full.
async function outgoingSince(sinceSec, fetchImpl) {
  const w = BCAST.checkWaits, LIMIT = 16;
  const scan = (txs, time, isOut) => {
    if (!Array.isArray(txs)) throw new Error("txs_unreadable");
    if (txs.length >= LIMIT && txs.every((t) => Number(time(t)) >= sinceSec)) throw new Error("txs_window_not_covered");
    return txs.some((t) => Number(time(t)) >= sinceSec && isOut(t));
  };
  try {
    const d = await getJsonRetry(`${TONAPI2}/blockchain/accounts/${TON_ADDRESS}/transactions?limit=${LIMIT}&sort_order=desc`, fetchImpl, undefined, "wallet-txs", w);
    return scan(d && d.transactions, (t) => t.utime, (t) => (Array.isArray(t.out_msgs) && t.out_msgs.length > 0) || (t.in_msg && t.in_msg.msg_type === "ext_in_msg"));
  } catch {
    const d = await getJsonRetry(`${TONCENTER3}/transactions?account=${TON_ADDRESS}&limit=${LIMIT}&sort=desc`, fetchImpl, undefined, "wallet-txs", w);
    return scan(d && d.transactions, (t) => t.now, (t) => (Array.isArray(t.out_msgs) && t.out_msgs.length > 0) || (t.in_msg && !t.in_msg.source));
  }
}
/** Did anything go out since `sig` was signed? -> {state: "unchanged" | "moved" | "unknown"}. Reads only. */
export async function chainCheck(sig, fetchImpl = fetch) {
  let ws;
  try { ws = await walletStateQuick(fetchImpl); } catch { return { state: "unknown", why: "wallet_state" }; }
  if (ws.seqno !== sig.seqno || (sig.needInit && ws.state === "active")) return { state: "moved", why: "seqno", seqno: ws.seqno, walletState: ws.state };
  let out;
  try { out = await outgoingSince(Math.floor(Date.parse(sig.at) / 1000) - 120, fetchImpl); } catch { return { state: "unknown", why: "transactions" }; }
  return out ? { state: "moved", why: "outgoing_tx" } : { state: "unchanged", seqno: ws.seqno };
}

/** Sends the one signed message: toncenter, then (only after the chain shows nothing went out) TonAPI and toncenter again. -> {outcome, tried, route?, code?}
 *  outcome: "sent" | "on_chain" (the chain shows it went out) | "refused" (every route refused AND the chain shows nothing went out) | "ambiguous" | "unknown" */
export async function broadcastSigned(signed, sig, fetchImpl = fetch) {
  const tried = [];
  let lastCode = null;
  for (let i = 0; i < BCAST.routes.length; i++) {
    if (i > 0) {
      await retry.sleep(BCAST.waits[i]);
      if (Date.now() / 1000 > signed.validUntil - 5) break;   // the signed message is about to expire: stop offering it
      const c = await chainCheck(sig, fetchImpl);
      tried.push({ check: c.state });
      if (c.state === "moved") return { outcome: "on_chain", tried };
      if (c.state !== "unchanged") return { outcome: "unknown", tried, code: lastCode };
    }
    const r = await postBoc(BCAST.routes[i], signed.boc, fetchImpl);
    tried.push({ route: r.route, result: r.ok ? "accepted" : r.refused ? "refused" : "ambiguous", code: r.code || null });
    if (r.ok) return { outcome: "sent", route: r.route, tried };
    lastCode = r.code;
    if (r.ambiguous) return { outcome: "ambiguous", tried, code: r.code };
  }
  const c = await chainCheck(sig, fetchImpl);
  tried.push({ check: c.state });
  if (c.state === "moved") return { outcome: "on_chain", tried };
  if (c.state !== "unchanged") return { outcome: "unknown", tried, code: lastCode };
  return { outcome: "refused", tried, code: lastCode };
}

/** A website approval that was marked used by a run whose signed message provably never went out (execution.unsent) counts again for THAT order only. */
export function isResumable(o) {
  const u = o && o.execution && o.execution.unsent;
  return !!(u && Number.isInteger(u.seqno) && o.approval && o.approval.usedAt && o.approval.usedFor === "execute" && !(o.txs || []).some((t) => t && t.status === "sent"));
}
async function approvalForRun(h, o, now = Date.now()) {
  const st = await h.approvalStatus("wallet", o, now);
  if (st.valid || st.reason !== "used" || !isResumable(o)) return st;
  const again = await h.approvalStatus("wallet", { ...o, approval: { ...o.approval, usedAt: null } }, now);   // expiry + exact-fields hash still checked
  return again.valid ? { valid: true, resumed: true } : again;
}
const viaWebOf = (o) => !!(o && o.approval && o.approval.method === "2fa");

async function markWentOut(env, o, h, sig, message) {
  const at = new Date().toISOString();
  if (!(o.txs || []).some((t) => t && t.status === "sent")) {
    o.txs = [...(o.txs || []), { chain: "ton", hash: (sig && sig.msgHash) || null, status: "sent", at, url: sig && sig.msgHash ? TON_TX_URL + sig.msgHash : WALLET_URL }];
  }
  o.execution = { ...(o.execution || {}), unsent: null, nextRetryAt: null, nextKind: null, final: "went_out" };
  h.setStatus(o, "submitted", message || "The TON wallet shows the buy went out. Waiting for MISSION to arrive (or the TON refund).");
  await h.saveOrder(env, o);
}
// Signed, every route refused, chain unchanged: back to "approved" with the pinned seqno; retried while the approval lasts. -> auto (bool)
async function parkUnsent(env, o, h, sig, viaWeb, code, now = Date.now()) {
  o.execution = { ...(o.execution || {}), unsent: { seqno: sig.seqno, needInit: !!sig.needInit, at: sig.at, validUntil: sig.validUntil, msgHash: sig.msgHash, code: code || null }, check: null,
    lastError: { at: new Date(now).toISOString(), step: "broadcast", code: code || "refused", retryable: true }, nextRetryAt: null, nextKind: null };
  let auto = false;
  if (viaWeb && h.scheduleRetry) {
    const nx = nextRetry(o, now);
    if (nx) { try { auto = !!(await h.scheduleRetry(o, nx.at, nx.kind)); } catch { auto = false; } }
    if (auto) { o.execution.nextRetryAt = new Date(nx.at).toISOString(); o.execution.nextKind = nx.kind; auto = nx.kind === "retry"; }
  }
  h.setStatus(o, "approved", unsentMessage(code, auto));
  await h.saveOrder(env, o);
  return auto;
}
async function startChecking(env, o, h, sig, code, now = Date.now()) {
  const n = ((o.execution && o.execution.check && o.execution.check.n) || 0);
  const at = now + BCAST.checkDelaysMs[Math.min(n, BCAST.checkDelaysMs.length - 1)];
  o.execution = { ...(o.execution || {}), signed: sig, check: { n, since: new Date(now).toISOString(), code: code || null }, nextRetryAt: null, nextKind: null };
  let scheduled = false;
  if (h.scheduleRetry) { try { scheduled = !!(await h.scheduleRetry(o, at, "check")); } catch { scheduled = false; } }
  if (scheduled) { o.execution.nextRetryAt = new Date(at).toISOString(); o.execution.nextKind = "check"; }
  h.setStatus(o, "checking", CHECKING_MESSAGE);
  await h.saveOrder(env, o);
  return scheduled;
}
/** A "checking" order: read the chain (never sign or send). Went out -> submitted. Provably not sent (seqno unchanged, no outgoing tx, the signed message's
 *  valid-until passed) -> "approved" with the pinned seqno (retried while the approval lasts) or "didn't go through". Otherwise look again later. */
export async function checkBroadcast(env, o, h, fetchImpl = fetch, now = Date.now(), runs = 0) {
  const sig = o.execution && o.execution.signed;
  if (o.status !== "checking" || !sig) return { done: true, reason: "not_checking" };
  const c = await chainCheck(sig, fetchImpl);
  const n = ((o.execution.check && o.execution.check.n) || 0) + 1;
  o.execution = { ...o.execution, check: { ...(o.execution.check || {}), n, at: new Date(now).toISOString(), state: c.state } };
  if (c.state === "moved") { await markWentOut(env, o, h, sig); return { done: true, reason: "went_out" }; }
  if (c.state === "unchanged" && now / 1000 > sig.validUntil + 10) {
    const web = viaWebOf(o);
    const ap = web ? await approvalForRun(h, { ...o, execution: { ...o.execution, unsent: sig } }, now) : { valid: true };
    if (web && !ap.valid) {
      o.execution = { ...o.execution, unsent: { ...sig }, final: "expired", nextRetryAt: null, nextKind: null };
      h.setStatus(o, "failed", UNSENT_FINAL_MESSAGE);
      await h.saveOrder(env, o);
      return { done: true, reason: "not_sent_expired" };
    }
    const auto = await parkUnsent(env, o, h, sig, web, o.execution.check && o.execution.check.code, now);
    return { done: !auto, reason: "not_sent_retrying" };
  }
  // still unknown, or the signed message could still be accepted: never resend meanwhile, look again later
  let at = now + BCAST.checkDelaysMs[Math.min(n, BCAST.checkDelaysMs.length - 1)];
  if (c.state === "unchanged") at = Math.max(at, (sig.validUntil + 15) * 1000);
  let scheduled = false;
  if (h.scheduleRetry && runs < RETRY_RUNS_CAP) { try { scheduled = !!(await h.scheduleRetry(o, at, "check")); } catch { scheduled = false; } }
  o.execution.nextRetryAt = scheduled ? new Date(at).toISOString() : null; o.execution.nextKind = scheduled ? "check" : null;
  o.message = CHECKING_MESSAGE; o.updatedAt = new Date(now).toISOString();
  await h.saveOrder(env, o);
  return { done: !scheduled, reason: "still_checking" };
}

/** Execute an approved order. helpers: {saveOrder, setStatus, spentToday, approvalStatus, markApprovalUsed, scheduleRetry?}. -> [body, status] */
export async function executeTonBuy(env, cfg, o, list, viaWeb, h, fetchImpl = fetch, expectAddress = TON_ADDRESS) {
  if (o.status === "confirmed" || o.status === "failed" || o.status === "submitted") return [{ ok: o.status !== "failed", idempotent: true, order: o }, 200];
  const lockKey = "wallet:exec:" + o.id;
  if (o.status === "checking") {   // reads the chain only; nothing is signed or sent from here
    if (await env.OTP_KV.get(lockKey)) return [{ error: "in_progress" }, 409];
    await env.OTP_KV.put(lockKey, "1", { expirationTtl: 120 });
    try { const r = await checkBroadcast(env, o, h, fetchImpl); return [{ ok: o.status !== "failed", checking: o.status === "checking", reason: r.reason, order: o }, o.status === "checking" ? 202 : 200]; }
    finally { await env.OTP_KV.delete(lockKey); }
  }
  if (o.status !== "awaiting_approval" && o.status !== "approved") return [{ error: "not_executable", status: o.status }, 409];
  if (!tonKeyPresent(env)) return [{ error: "ton_key_missing", message: tonBuyState(env).message }, 409];
  if (viaWeb) { const ap = await approvalForRun(h, o); if (!ap.valid) return [{ error: "approval_invalid", reason: ap.reason }, 403]; }
  if (await env.OTP_KV.get(lockKey)) return [{ error: "in_progress" }, 409];
  await env.OTP_KV.put(lockKey, "1", { expirationTtl: 120 });
  // An order that was signed before keeps that seqno for good (see the broadcast notes above).
  const pinned = (o.execution && (o.execution.unsent || o.execution.signed)) || null;
  let committed = false;   // true from the moment the approval is marked used (right before the broadcast)
  let sig = null;
  try {
    const pr = await planTonBuy(env, cfg, o, h.spentToday(list), fetchImpl);
    pr.problems.push(...compareTonQuote(pr.plan, (o.stonfi && o.stonfi.approvedQuote) || (o.stonfi && o.stonfi.createdQuote)));
    if (pr.problems.length && pr.problems.every((p) => p.error === "ton_balance_unavailable")) {
      const e = new Error("ton_balance_unavailable"); e.transient = true; e.step = "ton-balance"; throw e;
    }
    if (pr.problems.length) {
      h.setStatus(o, "rejected", "Pre-check failed: " + pr.problems.map((p) => p.error).join(", "));
      await h.saveOrder(env, o);
      return [{ error: "precheck_failed", problems: pr.problems, order: o }, 400];
    }
    const tx = await swapMessage(pr.plan);
    const ws = await walletState(fetchImpl);
    let seqno = ws.seqno, needInit = ws.state !== "active";
    if (pinned && Number.isInteger(pinned.seqno)) {
      if (ws.seqno !== pinned.seqno || (pinned.needInit && ws.state === "active")) {
        // the wallet moved after this order was signed: its earlier message went out. Never sign again.
        committed = true;
        h.markApprovalUsed(o, "execute");
        await markWentOut(env, o, h, null, "The TON wallet shows this buy went out after it was signed. Waiting for MISSION to arrive (or the TON refund).");
        return [{ ok: true, wentOut: true, order: o }, 200];
      }
      seqno = pinned.seqno; needInit = !!pinned.needInit;
    }
    const signed = await signSwap(env, tx, seqno, needInit, expectAddress);
    sig = { seqno, needInit, at: new Date().toISOString(), validUntil: signed.validUntil, msgHash: signed.msgHash };
    o.usdEstimate = pr.plan.usdEstimate; o.quote = pr.plan.quote; o.gasEstimate = pr.plan.gasEstimate;
    o.stonfi = { ...(o.stonfi || {}), executedQuote: snap(pr.plan), missionBefore: pr.plan.balances.mission, seqno };
    o.executedAt = new Date().toISOString();
    committed = true;
    clearTonBalanceCache();   // the wallet is about to spend: no earlier balance may stand in for a later read
    h.markApprovalUsed(o, "execute");
    o.execution = { ...(o.execution || {}), signed: sig, signings: ((o.execution && o.execution.signings) || 0) + 1 };
    h.setStatus(o, "executing", viaWeb ? "Approved on the website (2FA)" : "Approved in chat");
    await h.saveOrder(env, o);
    const b = await broadcastSigned(signed, sig, fetchImpl);
    o.execution = { ...o.execution, broadcast: { at: new Date().toISOString(), outcome: b.outcome, route: b.route || null, tried: b.tried.slice(-12) } };
    if (b.outcome === "sent") {
      o.txs = [...(o.txs || []), { chain: "ton", hash: signed.msgHash, status: "sent", at: new Date().toISOString(), url: TON_TX_URL + signed.msgHash, route: b.route }];
      o.execution = { ...o.execution, unsent: null, nextRetryAt: null, nextKind: null };
      h.setStatus(o, "submitted", "Sent to STON.fi; waiting for MISSION to arrive (or the TON refund).");
      await h.saveOrder(env, o);
      return [{ ok: true, order: o }, 200];
    }
    if (b.outcome === "on_chain") { await markWentOut(env, o, h, sig); return [{ ok: true, wentOut: true, order: o }, 200]; }
    if (b.outcome === "refused") {
      const auto = await parkUnsent(env, o, h, sig, viaWeb, b.code);
      return [{ error: "temporarily_unavailable", retryable: true, autoRetry: auto, step: "broadcast", message: o.message, order: o }, 503];
    }
    await startChecking(env, o, h, sig, b.code);   // ambiguous / chain unreadable: never resent; the chain is read again later
    return [{ error: "broadcast_unconfirmed", checking: true, message: o.message, order: o }, 202];
  } catch (e) {
    // A transient read failure (429 / 5xx / network) BEFORE anything was signed or broadcast never fails the order: it stays awaiting approval with its approval intact
    // (until the 15 minutes run out) and a plain message, so the same execute call can simply be made again.
    if (!committed && isTransient(e)) {
      o.updatedAt = new Date().toISOString();
      o.execution = { ...(o.execution || {}), attempts: ((o.execution && o.execution.attempts) || 0) + 1, lastError: { at: o.updatedAt, step: e.step || null, code: e.status ? "http_" + e.status : String((e && e.message) || e).slice(0, 60), retryable: true } };
      // A website-approved order retries by itself (Durable Object alarm); a chat-approved one has no stored approval, so it waits for the next execute call.
      let auto = false;
      if (viaWeb && h.scheduleRetry) {
        const nx = nextRetry(o);
        if (nx) { try { auto = !!(await h.scheduleRetry(o, nx.at, nx.kind)); } catch { auto = false; } }
        if (auto) o.execution.nextRetryAt = new Date(nx.at).toISOString(), o.execution.nextKind = nx.kind;
      }
      const msg = transientMessage(e, auto);
      o.message = msg;
      await h.saveOrder(env, o);
      return [{ error: "temporarily_unavailable", retryable: true, autoRetry: auto, step: e.step || null, message: msg, order: o }, 503];
    }
    const msg = String((e && e.message) || e).slice(0, 160);
    const sent = (o.txs || []).some((x) => x.status === "sent");
    // Something unexpected after the message was signed: it may or may not be out, so never fail it blindly; read the chain instead.
    if (committed && sig && !sent) { try { await startChecking(env, o, h, sig, "error"); return [{ error: "broadcast_unconfirmed", checking: true, message: o.message, order: o }, 202]; } catch { /* fall through */ } }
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
