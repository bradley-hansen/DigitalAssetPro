// Buy real Bitcoin (BTC on the Bitcoin network) with the hot wallet's BNB (BSC) or ETH (Ethereum) through a THORChain
// cross-chain swap. The BTC is paid out by THORChain straight to the owner's saved SELF-CUSTODY bc1 address.
//
// Safety model (same as the PancakeSwap/Uniswap buys in wallet.js):
//   - The dashboard only creates a request ({kind:"thorchain", chain, amount USD}). Nothing moves until Bradley approves it
//     (website 2FA approval, or his yes in the Grok Bot chat) and the bot calls POST /bot/wallet/execute.
//   - The BTC destination is NEVER taken from the client. The Worker picks the saved self-custody Bitcoin address from KV
//     (never a Coinbase/Robinhood-held one) and it must also equal THOR_BTC_PIN. The memo is re-parsed before signing.
//   - $25 per trade / $50 per day (shared with the other wallet orders) and the 0.002 BNB / 0.002 ETH gas reserve.
//   - At execution: fresh quote; reject if the expected BTC out fell more than 2% below the approved quote; reject if the
//     router is not the pinned THORChain router or the inbound vault is not an active Asgard vault; reject if the chain,
//     BTC or global trading is halted/paused. Deposit = router.depositWithExpiry(vault, 0x0, amount, memo, now+10min),
//     with a price limit (expected out minus the wallet slippage setting) in the memo, so a bad fill refunds instead.
//   - Signing uses the existing HOT_WALLET_PK through wallet.js sendTx; nothing here reads, returns or logs a key.
//   - There is no Bitcoin signing anywhere: BITCOIN_WALLET_PK is not used and BTC sends stay disabled.
import { Interface, getAddress } from "./ethers-lite.js";
import { CHAINS, rpc, nativeUsdPx, nativeBalancePub, gasPriceWeiPub, spentToday, fromAmount } from "./wallet.js";
import { normalizeBtcAddress } from "./btc.js";

export const THOR_NODES = ["https://gateway.liquify.com/chain/thorchain_api", "https://thornode.thorchain.network"];
export const THOR_TRACK = "https://track.thorchain.org/";
export const RUNESCAN_TX = "https://runescan.io/tx/";
export const MEMPOOL_TX = "https://mempool.space/tx/";
// The owner's self-custody wallet made on his laptop (t406u / t427u). The KV entry must match this exactly.
export const THOR_BTC_PIN = "bc1q9w8s8j48h00ftng0n3s6j0h4w4wpzk6vw3fzpd";
export const THOR_CHAINS = {
  bsc: { asset: "BSC.BNB", thor: "BSC", native: "BNB", label: "BSC", gasUnits: 80000 },
  eth: { asset: "ETH.ETH", thor: "ETH", native: "ETH", label: "Ethereum", gasUnits: 80000 },
};
// THORChain router contracts (from /thorchain/inbound_addresses and /vaults/asgard, Dec 2026). A different router at
// execution time is treated as suspicious: the order is rejected until this list is reviewed.
export const THOR_ROUTERS = {
  bsc: ["0xb30ec53f98ff5947ede720d32ac2da7e52a5f56b"],
  eth: ["0xd37bbe5744d730a1d98d8dc97c42f0ca46ad7146"],
};
export const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
export const thorRouterIface = new Interface([
  "function depositWithExpiry(address vault, address asset, uint256 amount, string memo, uint256 expiration) payable",
]);
export const MAX_DROP_BPS = 200;         // fresh quote may be at most 2% worse than the approved one
export const FEE_BLOCK_BPS = 5000;       // fees eating half or more of the trade: blocked
export const FEE_WARN_BPS = 1000;        // over 10%: warned
export const DEPOSIT_EXPIRY_SEC = 600;   // depositWithExpiry deadline: 10 minutes
const E10 = 10n ** 10n;                  // wei -> THORChain 1e8 units

const lc = (a) => String(a || "").toLowerCase();
const round = (n, dp) => { const f = 10 ** dp; return Math.round(n * f) / f; };
const sats = (x) => { try { return BigInt(String(x || "0")); } catch { return 0n; } };
const btcOf = (s) => Number(s) / 1e8;

let thorFetch = (...a) => fetch(...a);
export function setThorFetch(fn) { thorFetch = fn || ((...a) => fetch(...a)); }
const memo = new Map();
export function resetThorMemo() { memo.clear(); }

// GET a THORNode path. A JSON error answer (e.g. "trading is halted") is returned as {error}; only network/5xx falls through.
async function thorGet(path, timeoutMs = 9000) {
  let last = "thornode_unavailable";
  for (const base of THOR_NODES) {
    try {
      const r = await thorFetch(base + path, { headers: { Accept: "application/json", "User-Agent": "DigitalAssetPro/1.0 (+https://digitalassetpro.io)" }, signal: AbortSignal.timeout(timeoutMs) });
      const text = await r.text();
      let d = null; try { d = JSON.parse(text); } catch { d = null; }
      if (r.ok && d) return d;
      if (d && typeof d === "object" && d.message && r.status < 500 || (d && d.code != null && d.message)) return { error: String(d.message).slice(0, 220) };
      last = "thornode_http_" + r.status;
    } catch (e) { last = "thornode_unavailable"; }
  }
  return { error: last, network: true };
}
async function cached(key, ttl, fn) {
  const h = memo.get(key);
  if (h && Date.now() - h.at < ttl) return h.v;
  const v = await fn();
  if (v && !v.error) memo.set(key, { at: Date.now(), v });
  return v;
}

/** Halt / pause state for the source chain and BTC. -> {ok, src, btc, problems:[...]} */
export async function thorHalts(chainKey) {
  const d = await cached("inbound", 15000, () => thorGet("/thorchain/inbound_addresses"));
  if (!Array.isArray(d)) return { ok: false, problems: [{ error: "thor_status_unavailable", message: d && d.error }] };
  const src = d.find((x) => x.chain === THOR_CHAINS[chainKey].thor), btc = d.find((x) => x.chain === "BTC");
  const problems = [];
  const bad = (x) => !x || x.halted || x.chain_trading_paused || x.global_trading_paused;
  if (bad(src)) problems.push({ error: "thor_chain_halted", chain: chainKey, message: `THORChain has paused ${THOR_CHAINS[chainKey].label} trading right now.` });
  if (bad(btc)) problems.push({ error: "thor_btc_halted", message: "THORChain has paused Bitcoin trading right now." });
  return { ok: !problems.length, src: src ? { router: lc(src.router), address: lc(src.address), gasRate: src.gas_rate, gasRateUnits: src.gas_rate_units } : null,
    btc: btc ? { dustSats: Number(btc.dust_threshold || 0), outboundFeeSats: Number(btc.outbound_fee || 0) } : null, problems };
}

/** Active Asgard vault addresses + routers for a chain (vault rotation is normal; an unknown vault is not). */
export async function activeVaults(chainKey) {
  const d = await cached("asgard", 60000, () => thorGet("/thorchain/vaults/asgard", 12000));
  if (!Array.isArray(d)) return null;
  const want = THOR_CHAINS[chainKey].thor, out = [];
  for (const v of d) {
    if (v.status !== "ActiveVault") continue;
    const a = (v.addresses || []).find((x) => x.chain === want);
    const r = (v.routers || []).find((x) => x.chain === want);
    if (a) out.push({ address: lc(a.address), router: lc(r && r.router) });
  }
  return out;
}

/** The saved self-custody Bitcoin address. Never a client value, never a Coinbase/Robinhood-held entry. */
export async function btcDestination(env) {
  let c = {};
  try { c = JSON.parse((await env.OTP_KV.get("wallet:btc-config")) || "null") || {}; } catch { c = {}; }
  const rows = Array.isArray(c.addresses) ? c.addresses : (c.address ? [c] : []);
  const list = rows.map((r) => ({ address: normalizeBtcAddress(r && r.address), heldAt: String((r && r.heldAt) || "") }))
    .filter((r) => r.address && !/coinbase|robinhood/i.test(r.heldAt));
  if (!list.length) return { error: "btc_destination_not_set" };
  const e = list.find((r) => /self-custody/i.test(r.heldAt)) || list[0];
  if (e.address !== THOR_BTC_PIN) return { error: "btc_destination_mismatch" };
  return { address: e.address, heldAt: e.heldAt };
}

/** Parses a THORChain swap memo. -> {ok, asset, dest, limit, rest} ; only BTC.BTC to the given destination, no affiliate. */
export function parseThorMemo(memo, dest) {
  const parts = String(memo || "").split(":");
  if (parts.length < 3 || parts.length > 4) return { ok: false, error: "memo_shape" };
  if (!["=", "s", "swap"].includes(parts[0].toLowerCase())) return { ok: false, error: "memo_not_swap" };
  if (!["b", "btc.btc"].includes(parts[1].toLowerCase())) return { ok: false, error: "memo_not_btc" };
  if (parts[2] !== dest) return { ok: false, error: "memo_wrong_destination" };
  let limit = null, rest = [];
  if (parts[3] != null && parts[3] !== "") {
    const seg = parts[3].split("/");
    if (seg.length > 3 || !seg.every((x) => /^\d*$/.test(x))) return { ok: false, error: "memo_bad_limit" };
    limit = seg[0] === "" ? null : seg[0]; rest = seg.slice(1);
  }
  return { ok: true, asset: "BTC.BTC", dest, limit, rest };
}
export function memoWithLimit(memo, limitSats) {
  const parts = String(memo).split(":");
  const seg = parts[3] ? parts[3].split("/") : [];
  seg[0] = String(limitSats);
  return [parts[0], parts[1], parts[2], seg.join("/")].join(":");
}

/** Raw THORNode quote for `amount1e8` of the chain's native coin to BTC at `dest`. */
export async function thorQuote(chainKey, amount1e8, dest) {
  const qs = new URLSearchParams({ from_asset: THOR_CHAINS[chainKey].asset, to_asset: "BTC.BTC", amount: String(amount1e8), destination: dest });
  return cached("q:" + qs, 5000, () => thorGet("/thorchain/quote/swap?" + qs));
}

/**
 * Fresh quote plus every money check for a THORChain BTC buy. Never sends anything.
 * o = {chain: bsc|eth, amountType:"dollars", amount, to?}. Returns {ok, plan, problems}.
 */
export async function planThor(env, cfg, o, list, opts = {}) {
  const tc = THOR_CHAINS[o.chain], ch = CHAINS[o.chain];
  const problems = [];
  const plan = { chain: o.chain, kind: "thorchain", fromAsset: tc ? tc.asset : null, toAsset: "BTC.BTC" };
  if (!tc || !ch) return { ok: false, plan, problems: [{ error: "invalid_chain" }] };
  const dest = await btcDestination(env);
  if (dest.error) problems.push({ error: dest.error });
  if (o.to && dest.address && o.to !== dest.address) problems.push({ error: "btc_destination_changed" });
  const destAddr = dest.address || null;
  const [halts, nPx, bPx, nBal, gp] = await Promise.all([
    thorHalts(o.chain), nativeUsdPx(tc.native), nativeUsdPx("BTC").catch(() => null),
    cfg.address ? nativeBalancePub(o.chain, cfg.address) : Promise.resolve(0n), gasPriceWeiPub(o.chain),
  ]);
  problems.push(...halts.problems);
  const usd = round(Number(o.amount), 2);
  const amount1e8 = fromAmount(usd / nPx, 18) / E10;
  const amountWei = amount1e8 * E10;
  if (amount1e8 <= 0n) problems.push({ error: "amount_too_small" });
  if (usd < 1) problems.push({ error: "amount_too_small", min: 1 });
  if (usd > cfg.maxTradeUsd + 0.005) problems.push({ error: "exceeds_trade_cap", max: cfg.maxTradeUsd, usd });
  const spent = spentToday(list.filter((x) => x.id !== o.id));
  if (spent + usd > cfg.maxDailyUsd + 0.005) problems.push({ error: "exceeds_daily_cap", maxDailyUsd: cfg.maxDailyUsd, spentTodayUsd: spent, remainingTodayUsd: round(Math.max(0, cfg.maxDailyUsd - spent), 2) });
  // gas for router.depositWithExpiry (the real limit comes from eth_estimateGas at execution)
  const priceWei = gp * 12n / 10n, gasWei = BigInt(tc.gasUnits) * priceWei;
  const reserve = fromAmount(o.chain === "bsc" ? cfg.gasReserveBnb : cfg.gasReserveEth, 18);
  if (nBal < amountWei + gasWei + reserve) problems.push({ error: "insufficient_native", need: Number(amountWei + gasWei + reserve) / 1e18, have: Number(nBal) / 1e18, symbol: tc.native, note: "amount + gas + gas reserve" });
  plan.amountWei = amountWei.toString(); plan.amount1e8 = amount1e8.toString(); plan.usdEstimate = usd; plan.dest = destAddr;
  plan.gasEstimate = { units: tc.gasUnits, gasPriceGwei: round(Number(priceWei) / 1e9, 4), native: Number(gasWei) / 1e18, usd: round(Number(gasWei) / 1e18 * nPx, 4), symbol: tc.native };
  plan.balances = { native: Number(nBal) / 1e18 };
  const quoteView = { source: "THORNode", nativeSymbol: tc.native, nativeUsd: nPx, btcUsd: bPx, amountIn: Number(amountWei) / 1e18, amountInSymbol: tc.native, dest: destAddr, destHeldAt: dest.heldAt || "", at: new Date().toISOString(), warnings: [] };
  plan.quote = quoteView;
  if (!destAddr || amount1e8 <= 0n || !halts.ok) return { ok: false, plan, problems };
  const q = await thorQuote(o.chain, amount1e8, destAddr);
  if (!q || q.error) {
    const m = String((q && q.error) || "");
    if (/halt|paused/i.test(m)) problems.push({ error: "thor_chain_halted", message: `THORChain has paused ${tc.label} trading right now.` });
    else if (/not enough|less than|too small|dust|minimum/i.test(m)) problems.push({ error: "below_thor_minimum", message: m.slice(0, 160) });
    else problems.push({ error: q && q.network ? "quote_unavailable" : "thor_quote_error", message: m.slice(0, 160) });
    return { ok: false, plan, problems };
  }
  const memoP = parseThorMemo(q.memo, destAddr);
  if (!memoP.ok) problems.push({ error: "thor_memo_rejected", reason: memoP.error });
  const router = lc(q.router), vault = lc(q.inbound_address);
  if (!THOR_ROUTERS[o.chain].includes(router)) problems.push({ error: "thor_router_unknown" });
  if (halts.src && halts.src.router && halts.src.router !== router) problems.push({ error: "thor_router_mismatch" });
  if (opts.checkVault) {
    const vs = await activeVaults(o.chain);
    if (!vs) problems.push({ error: "thor_status_unavailable" });
    else if (!vs.some((v) => v.address === vault && (!v.router || v.router === router))) problems.push({ error: "thor_vault_not_active" });
  }
  const outSats = sats(q.expected_amount_out), f = q.fees || {};
  const minIn = sats(q.recommended_min_amount_in);
  const totalBps = Number(f.total_bps || 0);
  const slipPct = Math.min(15, Math.max(0.1, Number(cfg.slippagePct) || 3));
  const limitSats = outSats * BigInt(10000 - Math.round(slipPct * 100)) / 10000n;
  const dustSats = BigInt((halts.btc && halts.btc.dustSats) || 0);
  if (minIn > 0n && amount1e8 < minIn) problems.push({ error: "below_thor_minimum", minNative: Number(minIn) / 1e8, minUsd: round(Number(minIn) / 1e8 * nPx, 2), symbol: tc.native });
  if (outSats <= 0n || outSats <= dustSats) problems.push({ error: "below_thor_minimum", reason: "output_below_dust" });
  // Share of the trade lost to fees, including our own inbound gas, measured in USD.
  const gasUsd = Number(gasWei) / 1e18 * nPx;
  const feeSats = sats(f.total);
  const feeUsdBtc = bPx ? btcOf(feeSats) * bPx : null;
  const feeShareBps = Math.max(totalBps, bPx ? Math.round(((feeUsdBtc + gasUsd) / usd) * 10000) : 0);
  if (feeShareBps >= FEE_BLOCK_BPS) problems.push({ error: "thor_fees_too_high", feeBps: feeShareBps });
  else if (feeShareBps >= FEE_WARN_BPS) quoteView.warnings.push(`Fees are about ${(feeShareBps / 100).toFixed(1)}% of this trade.`);
  const expirySec = Number(q.expiry) || 0;
  if (expirySec && expirySec * 1000 < Date.now() + 60000) problems.push({ error: "thor_quote_expired" });
  const secs = Number(q.total_swap_seconds || 0) + Number(q.inbound_confirmation_seconds || 0) + Number(q.outbound_delay_seconds || 0);
  Object.assign(plan, { router, vault, memo: q.memo, memoWithLimit: memoP.ok ? memoWithLimit(q.memo, limitSats) : null, expectedOutSats: outSats.toString(), limitSats: limitSats.toString(), quoteExpiry: expirySec || null });
  Object.assign(quoteView, {
    expectedOut: btcOf(outSats), expectedOutSats: Number(outSats), expectedOutUsd: bPx ? round(btcOf(outSats) * bPx, 2) : null, outSymbol: "BTC",
    minOut: btcOf(limitSats), minOutSats: Number(limitSats), slippagePct: slipPct,
    fees: {
      inboundGasNative: Number(gasWei) / 1e18, inboundGasUsd: round(gasUsd, 4), inboundGasSymbol: tc.native,
      liquiditySats: Number(sats(f.liquidity)), liquidityUsd: bPx ? round(btcOf(sats(f.liquidity)) * bPx, 2) : null,
      outboundSats: Number(sats(f.outbound)), outboundUsd: bPx ? round(btcOf(sats(f.outbound)) * bPx, 2) : null,
      affiliateSats: Number(sats(f.affiliate)), totalSats: Number(feeSats), totalBps, totalUsd: bPx ? round(btcOf(feeSats) * bPx + gasUsd, 2) : null, shareBps: feeShareBps,
    },
    swapSlippageBps: Number(q.slippage_bps != null ? q.slippage_bps : (f.slippage_bps || 0)),
    estSeconds: secs || null,
    minAmountIn: Number(minIn) / 1e8, minAmountInUsd: round(Number(minIn) / 1e8 * nPx, 2),
    router, vault, memo: q.memo, quoteExpiry: expirySec ? new Date(expirySec * 1000).toISOString() : null,
  });
  return { ok: problems.length === 0, plan, problems };
}

/** Compares a fresh plan with the one Bradley approved. -> [] or problems. */
export function compareToApproved(fresh, approved) {
  const out = [];
  if (!approved || !approved.expectedOutSats) return [{ error: "approved_quote_missing" }];
  const a = sats(approved.expectedOutSats), f = sats(fresh.expectedOutSats);
  if (f * 10000n < a * BigInt(10000 - MAX_DROP_BPS)) out.push({ error: "thor_quote_dropped", approvedSats: Number(a), freshSats: Number(f), maxDropPct: MAX_DROP_BPS / 100 });
  if (approved.router && lc(approved.router) !== lc(fresh.router)) out.push({ error: "thor_router_changed" });
  if (approved.dest && approved.dest !== fresh.dest) out.push({ error: "btc_destination_changed" });
  return out;
}

/**
 * Allowlist for the one THORChain tx shape. Called on the exact tx right before signing (wallet.js sendTx).
 * to = pinned router, depositWithExpiry(vault = planned active vault, asset = native, amount == value, memo to the locked bc1, short expiry).
 */
export function assertThorDeposit(chainKey, tx, order) {
  const ch = CHAINS[chainKey];
  if (!ch || ch.readOnly || !THOR_CHAINS[chainKey]) throw new Error("chain_not_tradable");
  if (Number(tx.chainId) !== ch.id) throw new Error("wrong_chain");
  const to = lc(getAddress(tx.to));
  if (!THOR_ROUTERS[chainKey].includes(to)) throw new Error("thor_router_not_allowlisted");
  if (!order || order.kind !== "thorchain" || !order.plan || to !== lc(order.plan.router)) throw new Error("not_allowlisted");
  const value = BigInt(tx.value || 0);
  const p = thorRouterIface.parseTransaction({ data: tx.data, value });
  if (!p || p.name !== "depositWithExpiry") throw new Error("not_allowlisted");
  if (lc(p.args.asset) !== ZERO_ADDR) throw new Error("thor_asset_not_native");
  if (lc(p.args.vault) !== lc(order.plan.vault)) throw new Error("thor_vault_mismatch");
  if (value <= 0n || BigInt(p.args.amount) !== value || value !== BigInt(order.plan.amountWei)) throw new Error("bad_value");
  if (order.to !== THOR_BTC_PIN) throw new Error("btc_destination_not_locked");
  const m = parseThorMemo(p.args.memo, THOR_BTC_PIN);
  if (!m.ok || !m.limit || BigInt(m.limit) <= 0n) throw new Error("thor_memo_rejected");
  const exp = Number(p.args.expiration), now = Math.floor(Date.now() / 1000);
  if (!(exp > now && exp <= now + 1200)) throw new Error("thor_bad_expiry");
  return "thor_deposit";
}

/** THORChain progress for an inbound tx hash. -> {stage, btcTxid?, btcSats?, refunded?, message} */
export async function thorTxStatus(hash, dest) {
  const h = String(hash || "").replace(/^0x/i, "").toUpperCase();
  const d = await thorGet("/thorchain/tx/status/" + h);
  if (!d || d.error) return { stage: "unknown", message: d && d.error };
  const st = d.stages || {}, outs = Array.isArray(d.out_txs) ? d.out_txs : [];
  const btcOut = outs.find((x) => x && x.chain === "BTC" && lc(x.to_address) === lc(dest));
  const refund = outs.find((x) => x && x.chain !== "BTC" && /^refund/i.test(String(x.memo || "")));
  if (btcOut && btcOut.id && /^[0-9a-f]{64}$/i.test(btcOut.id) && !/^0+$/.test(btcOut.id)) {
    const coin = (btcOut.coins || []).find((c) => c.asset === "BTC.BTC") || {};
    return { stage: "done", btcTxid: lc(btcOut.id), btcSats: Number(coin.amount || 0) };
  }
  if (refund) return { stage: "refunded", refundTxid: lc(refund.id || ""), message: "THORChain refunded the swap to the hot wallet" };
  if (!st.inbound_observed || !st.inbound_observed.completed) return { stage: "observing", message: "Waiting for THORChain to see the deposit" };
  if (st.swap_status && st.swap_status.pending) return { stage: "swapping", message: "THORChain is swapping to BTC" };
  if (st.outbound_signed && st.outbound_signed.completed === false) return { stage: "outbound", message: "Swap done; THORChain is sending the BTC" };
  return { stage: "swapping", message: "THORChain is processing the swap" };
}

export function thorLinks(hash) {
  const h = String(hash || "").replace(/^0x/i, "");
  return { tracker: THOR_TRACK + h, runescan: RUNESCAN_TX + h };
}

/** Calldata for router.depositWithExpiry(vault, native, amount, memo, expiry). */
export function thorRouterData(vault, amountWei, memo, expirySec) {
  if (!memo) throw new Error("thor_memo_missing");
  return thorRouterIface.encodeFunctionData("depositWithExpiry", [getAddress(vault), ZERO_ADDR, amountWei, memo, expirySec]);
}
