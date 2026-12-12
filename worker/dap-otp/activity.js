// Transaction history for the asset detail modal.
//   GET /activity?symbol=ETH
// Auth (worker.js): signed-in owner (Firebase + 2FA) or the bot Bearer sync token.
// Sources, merged newest first:
//   1. Robinhood MCP ••6892 fills stored from POST /rh/snapshot {transactions:[...]} (KV rh:transactions).
//      The hourly sync may include this array; omitting it never wipes last-good fills.
//      Also the DAP /orders queue for that symbol (dashboard / Gemini / bot). Never talks to Robinhood itself.
//   2. Hot-wallet /wallet/orders and on-chain history for the configured 0x address
//      (native transfers in/out, ERC-20 transfers, via a free explorer API; last-good in KV if the explorer flakes).
//      Solana: getSignaturesForAddress on the owner and its token accounts (ATAs + getTokenAccountsByOwner), then getTransaction; last-good in KV.
// Nothing here places, previews, or cancels an order, and nothing calls get_accounts.

import { computeCostBasis, loadPriceStore, savePriceStore } from "./costbasis.js";
import { applyRequests, readRequestSenders, setChoice } from "./requests.js";
import { fetchBinplorerBsc, fetchBitcoinRows, advanceScan, fetchNodeRealRows } from "./chainhist.js";
import { btcSelfAddresses } from "./btc.js";
import { DOGE_ADDRESS, DOGE_VIEW_KEY, dogeRowsNet, fetchDogeRows, fetchDogePrice } from "./doge.js";
import { TON_ADDRESS, fetchTonRows, fetchTonPrice } from "./ton.js";
import { XRP_HOT_ADDRESS, fetchXrpHotRows } from "./xrp.js";
import { TOKENS, CHAINS, loadConfig, keyAddress, solRpc, normalizeSolAddress, associatedTokenAddress, SPL_TOKEN, SPL_TOKEN_2022, solTokenUsd, solDecimals } from "./wallet.js";

const RH_TX_KEY = "rh:transactions";
const RH_TX_MAX = 500;
const WALLET_LIST_KEY = "wallet:orders";
const DAP_LIST_KEY = "orders:list";
const CHAIN_CACHE_KEY = (chain, addr) => "activity:chain:v3:" + chain + ":" + String(addr).toLowerCase();
const LAST_KEY = (symbol) => "activity:lastgood:v2:" + String(symbol || "").toUpperCase();
const CACHE_TTL_MS = 5 * 60 * 1000;
const UA = "dap-otp-activity/1.0 (+https://digitalassetpro.io)";

export const EXPLORER_TX = { eth: "https://etherscan.io/tx/", bsc: "https://bscscan.com/tx/", base: "https://basescan.org/tx/", solana: "https://solscan.io/tx/" };
// Free etherscan-compatible explorers. Prefer Blockscout for ETH (Routescan 429s from Workers).
const EXPLORERS = {
  eth: [
    "https://eth.blockscout.com/api",
    "https://api.routescan.io/v2/network/mainnet/evm/1/etherscan/api",
  ],
  bsc: [
    "https://api.routescan.io/v2/network/bnb/mainnet/evm/56/etherscan/api",
    "https://api.routescan.io/v2/network/mainnet/evm/56/etherscan/api",
  ],
  base: [
    "https://api.routescan.io/v2/network/mainnet/evm/8453/etherscan/api",
  ],
};

const lc = (a) => String(a || "").toLowerCase();
const round = (n, dp) => { const f = 10 ** dp; return Math.round(Number(n) * f) / f; };
const FINITE = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

export function canonSymbol(s) {
  let x = String(s || "").trim().toUpperCase();
  if (x.endsWith("-USD")) x = x.slice(0, -4);
  return x;
}


const RH_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAP_RH_WINDOW_MS = 10 * 60 * 1000;

export function normalizeStatus(raw, { filledHint = false } = {}) {
  const s = String(raw || "").replace(/[\u0000-\u001f]/g, " ").trim().toLowerCase();
  if (/^cancel/.test(s) || s === "cancelled") return "canceled";
  if (/reject/.test(s)) return "rejected";
  if (/fail/.test(s)) return "failed";
  if (/expir/.test(s)) return "expired";
  if (/declin/.test(s)) return "declined";
  if (/partial/.test(s)) return "partially_filled";
  if (/^(filled|complete|completed|executed|confirmed)$/.test(s)) return s === "confirmed" ? "confirmed" : "filled";
  if (/^(pending|queued|submitted|open|new|awaiting_approval|approved)$/.test(s)) return s === "awaiting_approval" ? "pending" : s;
  if (!s) return filledHint ? "filled" : "unknown";
  return s.slice(0, 40);
}

function rhIdFromRaw(raw) {
  const direct = raw && (raw.robinhoodOrderId != null ? raw.robinhoodOrderId : (raw.orderId != null ? raw.orderId : null));
  if (direct != null && String(direct).trim()) return String(direct).slice(0, 80);
  const id = raw && raw.id != null ? String(raw.id) : "";
  if (RH_ID_RE.test(id)) return id;
  return null;
}

export function rhOrderId(t) {
  if (!t) return null;
  if (t.robinhoodOrderId) return String(t.robinhoodOrderId);
  if (t.source === "snapshot" && t.id && RH_ID_RE.test(String(t.id))) return String(t.id);
  return null;
}

function qtyClose(a, b) {
  if (a == null || b == null) return false;
  const x = Number(a), y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const d = Math.abs(x - y);
  return d <= 0.01 || d / Math.max(Math.abs(x), Math.abs(y), 1) < 1e-6;
}

function dapReachedRh(t) {
  if (!t || t.source !== "dap_order") return false;
  if (rhOrderId(t)) return true;
  const s = String(t.status || "").toLowerCase();
  if (/^(pending|declined|canceled|cancelled|rejected|failed|expired|unknown)$/.test(s)) return false;
  return /^(filled|partially_filled|submitted|executed|confirmed|approved)/.test(s);
}

function preferRhFill(rh, dap) {
  return {
    ...dap,
    ...rh,
    id: rh.id || rhOrderId(rh) || dap.id,
    qty: rh.qty != null ? rh.qty : dap.qty,
    price: rh.price != null ? rh.price : dap.price,
    value: rh.value != null ? rh.value : dap.value,
    at: rh.at || dap.at,
    status: rh.status || dap.status,
    source: "snapshot",
    venue: "robinhood",
    robinhoodOrderId: rhOrderId(rh) || rhOrderId(dap),
    dapOrderId: dap.id || null,
  };
}

export function collapseDapAndRh(rows) {
  const snaps = [], daps = [], others = [];
  for (const t of rows) {
    if (!t) continue;
    if (t.source === "snapshot") snaps.push(t);
    else if (t.source === "dap_order") daps.push(t);
    else others.push(t);
  }
  const used = new Set();
  const out = [];
  for (const rh of snaps) {
    const rid = rhOrderId(rh);
    let partner = rid ? daps.find((d) => !used.has(d.id) && rhOrderId(d) === rid) : null;
    if (!partner) {
      const rhAt = Date.parse(rh.at);
      partner = daps.find((d) => {
        if (used.has(d.id) || !dapReachedRh(d)) return false;
        if (canonSymbol(d.symbol) !== canonSymbol(rh.symbol) || d.type !== rh.type) return false;
        if (!qtyClose(d.qty, rh.qty)) return false;
        const dt = Math.abs(Date.parse(d.at) - rhAt);
        return Number.isFinite(dt) && dt <= DAP_RH_WINDOW_MS;
      });
    }
    if (partner) {
      used.add(partner.id);
      out.push(preferRhFill(rh, partner));
    } else {
      out.push(rid && !rh.robinhoodOrderId ? { ...rh, robinhoodOrderId: rid } : rh);
    }
  }
  for (const d of daps) if (!used.has(d.id)) out.push(d);
  return [...out, ...others];
}

export function normalizeRhTx(raw) {
  if (!raw || typeof raw !== "object") return null;
  const symbol = String(raw.symbol || "").trim().toUpperCase().slice(0, 16);
  if (!/^[A-Z0-9.-]{1,16}$/.test(symbol)) return null;
  let type = String(raw.type || raw.side || raw.action || "").toLowerCase();
  if (type === "buy" || type === "bid") type = "buy";
  else if (type === "sell" || type === "ask") type = "sell";
  else if (type === "swap") type = "swap";
  else if (/deposit|receive|transfer_?in|credit/i.test(type)) type = "deposit";
  else if (/withdraw|send|transfer_?out|debit/i.test(type)) type = "withdraw";
  else return null;
  const atRaw = raw.at || raw.filledAt || raw.executedAt || raw.updatedAt || raw.createdAt || raw.time || raw.timestamp;
  const at = new Date(typeof atRaw === "number" && atRaw < 1e12 ? atRaw * 1000 : atRaw);
  if (Number.isNaN(at.getTime())) return null;
  const qty = FINITE(raw.qty != null ? raw.qty : (raw.filledQty != null ? raw.filledQty : raw.quantity));
  const price = FINITE(raw.price != null ? raw.price : (raw.avgPrice != null ? raw.avgPrice : raw.averagePrice));
  let value = FINITE(raw.value != null ? raw.value : (raw.usd != null ? raw.usd : raw.amountUsd));
  if (value == null && qty != null && price != null) value = round(qty * price, 2);
  const filledHint = qty != null && qty > 0 && (raw.filledAt || raw.executedAt || /fill/i.test(String(raw.status || "")));
  const status = normalizeStatus(raw.status, { filledHint });
  const rhId = rhIdFromRaw(raw);
  const id = String(raw.id || rhId || `rh:${symbol}:${at.toISOString()}:${type}:${qty}`).slice(0, 96);
  return { id, symbol, type, at: at.toISOString(), qty, price, value, status, venue: "robinhood", source: "snapshot", robinhoodOrderId: rhId };
}

export async function loadRhTransactions(env) {
  try {
    const l = JSON.parse((await env.OTP_KV.get(RH_TX_KEY)) || "[]");
    return Array.isArray(l) ? l : [];
  } catch { return []; }
}

export async function mergeRhTransactions(env, incoming) {
  const add = (Array.isArray(incoming) ? incoming : []).map(normalizeRhTx).filter(Boolean);
  if (!add.length) return loadRhTransactions(env);
  const prev = await loadRhTransactions(env);
  const byId = new Map(prev.map((t) => [t.id, t]));
  for (const t of add) byId.set(t.id, t);
  const next = [...byId.values()].sort((a, b) => (b.at < a.at ? -1 : b.at > a.at ? 1 : 0)).slice(0, RH_TX_MAX);
  await env.OTP_KV.put(RH_TX_KEY, JSON.stringify(next));
  return next;
}

function mapDapOrder(o) {
  if (!o || !o.symbol) return null;
  const type = o.side === "sell" ? "sell" : "buy";
  const at = o.executedAt || ((o.status === "filled" || o.status === "partially_filled") ? o.updatedAt : null) || o.createdAt;
  if (!at) return null;
  const qty = FINITE(o.filledQty != null ? o.filledQty : (o.amountType === "coins" ? o.amount : null));
  const price = FINITE(o.avgPrice != null ? o.avgPrice : o.limitPrice);
  let value = null;
  if (o.amountType === "dollars") value = FINITE(o.amount);
  else if (qty != null && price != null) value = round(qty * price, 2);
  return {
    id: "dap:" + o.id, symbol: String(o.symbol).toUpperCase(), type, at, qty, price, value,
    status: normalizeStatus(o.status), venue: "robinhood", source: "dap_order", robinhoodOrderId: o.robinhoodOrderId || null,
  };
}

function walletTxHash(o) {
  const swap = (o.txs || []).find((x) => x && x.kind === "swap" && x.hash);
  const any = (o.txs || []).find((x) => x && x.hash);
  return (swap || any || {}).hash || null;
}

/** Recorded wallet-buy costs by tx hash: what a filled DAP wallet buy paid (usdEstimate), used instead of a candle price for that receive. */
export function recordedBuyCosts(orders) {
  const out = {};
  for (const o of Array.isArray(orders) ? orders : []) {
    if (!o || o.side !== "buy" || /fail|cancel|reject|expire|pending|submit/i.test(String(o.status || ""))) continue;
    const h = walletTxHash(o), usd = Number(o.usdEstimate);
    if (h && Number.isFinite(usd) && usd > 0) out[String(h).toLowerCase()] = usd;
  }
  return out;
}

export function walletOrderType(o) {
  if (o && o.purpose === "transfer_to_robinhood") return "transfer_to_robinhood";
  return o && o.side === "send" ? "withdraw" : "swap";
}
function mapWalletOrder(o) {
  if (!o || !o.symbol) return null;
  const type = walletOrderType(o);
  const at = o.executedAt || o.updatedAt || o.createdAt;
  if (!at) return null;
  const quote = (o.plan && o.plan.quote) || o.quote || {};
  const qty = FINITE(o.side === "send" ? o.amount : o.filledQty != null ? o.filledQty : (o.side === "sell" ? quote.amountIn : quote.expectedOut));
  const price = FINITE(quote.priceUsd);
  const value = FINITE(o.usdEstimate != null ? o.usdEstimate : (qty != null && price != null ? qty * price : null));
  const hash = walletTxHash(o);
  const chain = o.chain || (TOKENS[o.symbol] && TOKENS[o.symbol].trade) || null;
  return {
    id: "wo:" + o.id, symbol: String(o.symbol).toUpperCase(), type, at, qty, price, value: value != null ? round(value, 2) : null,
    status: o.status || "unknown", venue: "hot_wallet", source: "wallet_order", chain,
    txHash: hash || null, explorerUrl: hash && chain && EXPLORER_TX[chain] ? EXPLORER_TX[chain] + hash : null,
  };
}

async function loadJsonList(env, key) {
  try { const l = JSON.parse((await env.OTP_KV.get(key)) || "[]"); return Array.isArray(l) ? l : []; } catch { return []; }
}

async function etherscanAccount(base, action, address) {
  const qs = new URLSearchParams({ module: "account", action, address, sort: "desc", page: "1", offset: "100" });
  const r = await fetch(base + "?" + qs, { headers: { Accept: "application/json", "User-Agent": UA }, signal: AbortSignal.timeout(10000) });
  const text = await r.text();
  if (!r.ok) { const e = new Error("explorer_http_" + r.status); e.status = r.status; throw e; }
  let d;
  try { d = JSON.parse(text); } catch { const e = new Error("explorer_non_json"); e.status = r.status; throw e; }
  if (String(d.status) === "0" && !Array.isArray(d.result)) {
    const msg = String(d.result || d.message || "error");
    if (/no transaction|not found|empty|chain not supported/i.test(msg)) return [];
    const e = new Error("explorer_" + msg.slice(0, 80)); throw e;
  }
  return Array.isArray(d.result) ? d.result : [];
}

export async function fetchExplorerRows(chain, address) {
  const bases = EXPLORERS[chain] || [];
  let lastErr;
  for (const base of bases) {
    const results = await Promise.allSettled([
      etherscanAccount(base, "txlist", address),
      etherscanAccount(base, "txlistinternal", address),
      etherscanAccount(base, "tokentx", address),
    ]);
    const [ext, intern, token] = results.map((r) => r.status === "fulfilled" ? r.value : []);
    if (results.some((r) => r.status === "fulfilled")) {
      return { ext, intern, token, source: base, tokenOk: results[2].status === "fulfilled" };
    }
    lastErr = (results[0].reason || results[1].reason || results[2].reason);
  }
  if (chain === "eth") {
    try { return await fetchBlockchairPack(address); }
    catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("no_explorer");
}

// Blockchair includes internal ETH calls (Routescan 429s Cloudflare Worker IPs; Blockscout often challenges them).
export async function fetchBlockchairPack(address) {
  const url = "https://api.blockchair.com/ethereum/dashboards/address/" + address + "?limit=80";
  const r = await fetch(url, { headers: { Accept: "application/json", "User-Agent": UA }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) { const e = new Error("blockchair_http_" + r.status); e.status = r.status; throw e; }
  const d = await r.json();
  const table = d && d.data || {};
  const rec = table[String(address).toLowerCase()] || table[Object.keys(table)[0]] || {};
  const intern = [];
  for (const c of rec.calls || []) {
    if (!c || !c.transaction_hash) continue;
    const ts = Date.parse(String(c.time || "").replace(" ", "T") + (String(c.time || "").endsWith("Z") ? "" : "Z"));
    intern.push({
      hash: c.transaction_hash,
      transactionHash: c.transaction_hash,
      from: c.sender,
      to: c.recipient,
      value: String(c.value == null ? "0" : c.value),
      timeStamp: Number.isFinite(ts) ? String(Math.floor(ts / 1000)) : "",
      isError: c.transferred === false ? "1" : "0",
    });
  }
  const ext = [];
  for (const tx of rec.transactions || []) {
    if (!tx || !(tx.hash || tx.transaction_hash)) continue;
    const hash = tx.hash || tx.transaction_hash;
    const ts = Date.parse(String(tx.time || "").replace(" ", "T") + (String(tx.time || "").endsWith("Z") ? "" : "Z"));
    ext.push({
      hash, from: tx.sender || tx.from, to: tx.recipient || tx.to,
      value: String(tx.value == null ? "0" : tx.value),
      timeStamp: Number.isFinite(ts) ? String(Math.floor(ts / 1000)) : "",
      isError: "0",
    });
  }
  return { ext, intern, token: [], source: "blockchair", tokenOk: false };
}

function tokenByAddress(chain, contract) {
  const want = lc(contract);
  for (const [sym, t] of Object.entries(TOKENS)) {
    if (t.addrs && t.addrs[chain] && lc(t.addrs[chain]) === want) return { symbol: sym, decimals: t.decimals };
  }
  return null;
}

export function rowsFromExplorer({ chain, address, ext = [], intern = [], token = [], prices = {} }) {
  const me = lc(address);
  const out = [];
  const nativeSym = (CHAINS[chain] && CHAINS[chain].native) || (chain === "bsc" ? "BNB" : "ETH");
  const nativePrice = prices[nativeSym];
  const pushNative = (row, kind) => {
    if (!row || String(row.isError) === "1") return;
    const valueWei = BigInt(String(row.value || "0"));
    if (valueWei <= 0n) return;
    const from = lc(row.from), to = lc(row.to);
    if (from !== me && to !== me) return;
    const type = to === me ? "deposit" : "withdraw";
    const qty = Number(valueWei) / 1e18;
    const price = FINITE(nativePrice);
    const hash = row.hash || row.transactionHash;
    const ts = Number(row.timeStamp);
    if (!hash || !Number.isFinite(ts)) return;
    out.push({
      id: "onchain:" + chain + ":" + hash + ":" + type + ":" + kind + ":" + (row.traceId || row.index || out.length),
      symbol: nativeSym, type, dir: to === me ? "in" : "out", at: new Date(ts * 1000).toISOString(), qty, price,
      value: price != null ? round(qty * price, 2) : null,
      status: "confirmed", venue: "hot_wallet", source: "onchain", chain,
      txHash: hash, explorerUrl: EXPLORER_TX[chain] + hash, counterparty: to === me ? from : to,
    });
  };
  for (const r of ext) pushNative(r, "tx");
  for (const r of intern) pushNative(r, "int");
  for (const r of token) {
    const meta = tokenByAddress(chain, r.contractAddress);
    if (!meta) continue;
    const from = lc(r.from), to = lc(r.to);
    if (from !== me && to !== me) continue;
    const dec = Number(r.tokenDecimal);
    const decimals = Number.isFinite(dec) ? dec : meta.decimals;
    const raw = BigInt(String(r.value || "0"));
    if (raw <= 0n) continue;
    const qty = Number(raw) / 10 ** decimals;
    const price = FINITE(prices[meta.symbol]);
    const hash = r.hash || r.transactionHash;
    const ts = Number(r.timeStamp);
    if (!hash || !Number.isFinite(ts)) continue;
    out.push({
      id: "onchain:" + chain + ":" + hash + ":" + (to === me ? "in" : "out") + ":" + meta.symbol + ":" + (r.logIndex != null && r.logIndex !== "" ? r.logIndex : out.length),
      symbol: meta.symbol, type: to === me ? "deposit" : "withdraw", dir: to === me ? "in" : "out",
      at: new Date(ts * 1000).toISOString(), qty, price,
      value: price != null ? round(qty * price, 2) : null,
      status: "confirmed", venue: "hot_wallet", source: "onchain", chain,
      txHash: hash, explorerUrl: EXPLORER_TX[chain] + hash, counterparty: to === me ? from : to,
    });
  }
  return out;
}

// fetcher(chain, address, prices) -> rows. Default: the etherscan-compatible explorers (+ a balance-scan fallback if they all fail).
// opts.failCooldownMs (TON): after a refresh fails, don't hit the sources again for that long (the last good rows are served, marked stale), so a rate-limited shared IP isn't hammered.
// The cache record also notes which source answered last and when/why the last refresh failed (`sync`), so the dashboard's data can be checked without reading KV.
export async function loadChainActivity(env, chain, address, prices, fetcher, opts = {}) {
  const key = CHAIN_CACHE_KEY(chain, address);
  let cached = null;
  try { cached = JSON.parse((await env.OTP_KV.get(key)) || "null"); } catch { cached = null; }
  const syncOf = (c, extra) => ({ at: c && c.at || null, source: c && c.src || null, trail: c && c.trail || null, ms: c && c.ms != null ? c.ms : null, failAt: c && c.failAt || null, lastError: c && c.lastError || null, ...extra });
  // opts.explains(rows): false when the cached history can't explain the balance the card already shows (a new receive/send the cache is missing): refresh now.
  const fresh = cached && Date.now() - Date.parse(cached.at || 0) < CACHE_TTL_MS && Array.isArray(cached.rows) && !(opts.explains && Date.now() - Date.parse(cached.at || 0) > 20000 && !opts.explains(cached.rows));   // at most one re-read per 20s
  if (fresh) return { rows: cached.rows, stale: false, error: null, sync: syncOf(cached, { served: "cache" }) };
  const cooling = opts.failCooldownMs && cached && cached.failAt && Date.now() - Date.parse(cached.failAt) < opts.failCooldownMs && Array.isArray(cached.rows);
  if (cooling) return { rows: cached.rows.map((r) => ({ ...r, stale: true })), stale: true, error: String(cached.lastError || "refresh_failed").slice(0, 80), sync: syncOf(cached, { served: "stale_cooldown" }) };
  const t0 = Date.now();
  try {
    const rows = fetcher ? await fetcher(chain, address, prices) : await explorerRows(chain, address, prices);
    // Finalized transfers never change: keep every row ever seen, so a later explorer gap can't drop one.
    const have = new Set(rows.map((r) => r.id));
    const keep = cached && Array.isArray(cached.rows) ? cached.rows.filter((r) => !have.has(r.id)) : [];
    const rec = { at: new Date().toISOString(), rows: [...rows, ...keep], src: rows.source || null, trail: rows.trail || null, ms: Date.now() - t0 };
    try { await env.OTP_KV.put(key, JSON.stringify(rec), { expirationTtl: 30 * 86400 }); } catch { /* best effort */ }
    return { rows: rec.rows, stale: false, error: null, sync: syncOf(rec, { served: "refresh" }) };
  } catch (e) {
    const msg = String(e && e.message || e).slice(0, 80);
    if (opts.failCooldownMs) {   // remember the failure (rows and last good time untouched)
      const rec = { ...(cached || { at: "1970-01-01T00:00:00.000Z", rows: [] }), failAt: new Date().toISOString(), lastError: msg };
      try { await env.OTP_KV.put(key, JSON.stringify(rec), { expirationTtl: 30 * 86400 }); } catch { /* best effort */ }
      cached = rec;
    }
    if (cached && Array.isArray(cached.rows) && cached.rows.length) {
      return { rows: cached.rows.map((r) => ({ ...r, stale: true })), stale: true, error: msg, sync: syncOf(cached, { served: "stale_error" }) };
    }
    return { rows: [], stale: false, error: msg, sync: syncOf(cached, { served: "error" }) };
  }
}
async function explorerRows(chain, address, prices, extra) {
  const pack = await fetchExplorerRows(chain, address);
  const rows = rowsFromExplorer({ chain, address, ext: pack.ext, intern: pack.intern, token: pack.token, prices });
  if (!pack.tokenOk && extra) rows.push(...(await extra()));   // explorer answered without token transfers: read those from the chain
  return rows;
}

const SOL_CACHE_KEY = (addr) => "activity:chain:solana:v6:" + String(addr || "");
const SOL_SIG_LIMIT = 12;
const SOL_CACHE_TTL_MS = 60 * 1000;
const pubkey = (k) => typeof k === "string" ? k : (k && (k.pubkey || k.toString())) || "";

// preBalances/postBalances follow static keys, then loaded writable, then loaded readonly.
// jsonParsed accountKeys often already include lookup-table accounts; only append leftovers.
export function solAccountKeys(tx) {
  const msg = (tx && tx.transaction && tx.transaction.message) || {};
  const staticKeys = (msg.accountKeys && msg.accountKeys.length ? msg.accountKeys : (msg.staticAccountKeys || [])).map(pubkey).filter(Boolean);
  const loaded = (tx && tx.meta && tx.meta.loadedAddresses) || {};
  const extra = [...(loaded.writable || []), ...(loaded.readonly || [])].map(pubkey).filter(Boolean);
  const keys = staticKeys.slice();
  const preLen = ((tx && tx.meta && tx.meta.preBalances) || []).length;
  if (extra.length && keys.length < preLen) {
    const have = new Set(keys);
    for (const k of extra) if (!have.has(k)) { have.add(k); keys.push(k); }
  }
  return keys;
}

async function solOwnerTip(owner) {
  try {
    const r = await solRpc("getSignaturesForAddress", [owner, { limit: 1 }]);
    const s = Array.isArray(r) && r[0];
    return s && s.signature ? s.signature : "";
  } catch {
    return null;
  }
}

export function rowsFromSolTx(tx, owner, prices = {}) {
  if (!tx || !tx.meta || tx.meta.err) return [];
  const sig = (tx.transaction && (tx.transaction.signatures || [])[0]) || null;
  if (!sig) return [];
  const at = tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : new Date().toISOString();
  const keys = solAccountKeys(tx);
  const out = [];
  const usdVal = (qty, px) => { const v = qty * px; if (!Number.isFinite(v)) return null; return Math.abs(v) < 0.01 ? round(v, 6) : round(v, 2); };
  const row = (type, symbol, qty) => {
    const px = FINITE(prices[symbol]);
    return {
      id: "onchain:solana:" + sig + ":" + type + ":" + symbol, at, type, symbol, qty,
      price: px, value: px != null ? usdVal(qty, px) : null,
      status: "confirmed", venue: "hot_wallet", source: "onchain", chain: "solana",
      txHash: sig, explorerUrl: EXPLORER_TX.solana + sig,
    };
  };
  const i = keys.findIndex((k) => k === owner);
  if (i >= 0) {
    const pre = Number((tx.meta.preBalances || [])[i] || 0), post = Number((tx.meta.postBalances || [])[i] || 0);
    const fee = keys[0] === owner ? Number(tx.meta.fee || 0) : 0;
    const moved = post - pre + fee;
    if (moved !== 0) out.push(row(moved > 0 ? "deposit" : "withdraw", "SOL", Math.abs(moved) / 1e9));
  }
  const byIdx = {};
  for (const b of tx.meta.preTokenBalances || []) if (b && b.owner === owner) byIdx[b.accountIndex] = { pre: b, post: null };
  for (const b of tx.meta.postTokenBalances || []) if (b && b.owner === owner) { byIdx[b.accountIndex] = byIdx[b.accountIndex] || { pre: null, post: null }; byIdx[b.accountIndex].post = b; }
  const rawAmt = (b) => BigInt(String((b && b.uiTokenAmount && b.uiTokenAmount.amount) || "0"));
  for (const { pre, post } of Object.values(byIdx)) {
    const info = post || pre;
    const mint = info && info.mint;
    const hit = Object.entries(TOKENS).find(([, t]) => t.solana === mint);
    if (!hit) continue;
    const [sym, t] = hit;
    const delta = rawAmt(post) - rawAmt(pre);
    if (delta === 0n) continue;
    // The SPL mint's own decimals (from the transaction) win: BabyDoge on Solana has 1, while TOKENS.BABYDOGE.decimals (BSC/ETH/TON) is 9.
    const txDec = info && info.uiTokenAmount && info.uiTokenAmount.decimals;
    const dec = txDec != null && txDec !== "" && Number.isFinite(Number(txDec)) ? Number(txDec) : solDecimals(t);
    const qty = Number(delta < 0n ? -delta : delta) / (10 ** dec);
    if (!(qty > 0)) continue;
    out.push(row(delta > 0n ? "deposit" : "withdraw", sym, qty));
  }
  return out;
}

async function solActivityAddresses(owner) {
  const out = [owner];
  const seen = new Set([owner]);
  const add = (a) => { if (a && !seen.has(a)) { seen.add(a); out.push(a); } };
  for (const t of Object.values(TOKENS)) {
    if (!t.solana) continue;
    for (const prog of [SPL_TOKEN, SPL_TOKEN_2022]) {
      try { add(await associatedTokenAddress(owner, t.solana, prog)); } catch { /* skip a bad mint */ }
    }
  }
  // When an RPC allows the indexed listing, also include any non-ATA token account.
  for (const prog of [SPL_TOKEN, SPL_TOKEN_2022]) {
    try {
      const r = await solRpc("getTokenAccountsByOwner", [owner, { programId: prog }, { encoding: "jsonParsed", commitment: "confirmed" }]);
      for (const acc of (r && r.value) || []) add(acc && acc.pubkey);
    } catch { /* ATAs still cover the usual receive path */ }
  }
  return out;
}

async function loadSolActivity(env, solAddr, prices) {
  const key = SOL_CACHE_KEY(solAddr);
  const cached = await (async () => { try { return JSON.parse((await env.OTP_KV.get(key)) || "null"); } catch { return null; } })();
  const ageMs = cached && cached.at ? Date.now() - Date.parse(cached.at) : Infinity;
  const usable = cached && Array.isArray(cached.rows) && Number.isFinite(ageMs);
  if (usable && ageMs < SOL_CACHE_TTL_MS) {
    const tip = await solOwnerTip(solAddr);
    // Same owner tip (or the tip check failed): reuse the short cache. A new native SOL
    // deposit always changes the owner's newest signature, so it is not served stale.
    if (tip == null || tip === (cached.tip || "")) return { rows: cached.rows, stale: false, error: null };
  }
  try {
    const addrs = await solActivityAddresses(solAddr);
    let sigOk = 0, sigErr = 0;
    const packs = await Promise.all(addrs.map(async (a) => {
      try { const r = await solRpc("getSignaturesForAddress", [a, { limit: SOL_SIG_LIMIT }]); sigOk++; return r; }
      catch { sigErr++; return []; }
    }));
    if (!sigOk && sigErr) throw new Error("sol_signatures");
    const bySig = new Map();
    for (const sigs of packs) {
      for (const s of Array.isArray(sigs) ? sigs : []) {
        if (!s || !s.signature || s.err || bySig.has(s.signature)) continue;
        bySig.set(s.signature, s);
      }
    }
    const list = [...bySig.values()].sort((a, b) => (b.blockTime || 0) - (a.blockTime || 0)).slice(0, SOL_SIG_LIMIT);
    // Finalized transactions never change: keep each slimmed tx in KV by signature, so a later flaky RPC read
    // can't drop it, and fetch only the ones we don't have yet (retrying each).
    const slim = (tx) => ({ blockTime: tx.blockTime, meta: { err: tx.meta.err, fee: tx.meta.fee, preBalances: tx.meta.preBalances, postBalances: tx.meta.postBalances, preTokenBalances: tx.meta.preTokenBalances || [], postTokenBalances: tx.meta.postTokenBalances || [], loadedAddresses: tx.meta.loadedAddresses || { writable: [], readonly: [] } }, transaction: { signatures: tx.transaction.signatures, message: { accountKeys: solAccountKeys(tx) } } });
    const getTx = async (sig) => {
      const k = "activity:soltx:" + sig;
      try { const c = JSON.parse((await env.OTP_KV.get(k)) || "null"); if (c && c.meta) return c; } catch { /* refetch */ }
      for (let n = 0; n < 3; n++) {
        try {
          const tx = await solRpc("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
          if (tx && tx.meta) { const sl = slim(tx); try { await env.OTP_KV.put(k, JSON.stringify(sl), { expirationTtl: 90 * 86400 }); } catch { /* best effort */ } return sl; }
        } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 300 * (n + 1)));
      }
      return null;
    };
    const rows = [];
    let missing = 0;
    for (let i = 0; i < list.length; i += 3) {
      const txs = await Promise.all(list.slice(i, i + 3).map((s) => getTx(s.signature)));
      for (const tx of txs) { if (!tx) missing++; else rows.push(...rowsFromSolTx(tx, solAddr, prices)); }
    }
    if (missing) {
      // Partial: don't cache it as complete. Fall back to last-good rows for what's missing.
      const prev = cached && Array.isArray(cached.rows) ? cached.rows : [];
      const have = new Set(rows.map((r) => r.id));
      return { rows: [...rows, ...prev.filter((r) => !have.has(r.id)).map((r) => ({ ...r, stale: true }))], stale: true, error: "sol_partial" };
    }
    const ownerPack = packs[0];
    // Finalized transfers never disappear: keep earlier rows a flaky signature read missed (one token account's
    // getSignaturesForAddress can fail while the others succeed). On such a partial read keep the old tip so the next call retries.
    const prevRows = cached && Array.isArray(cached.rows) ? cached.rows : [];
    const haveIds = new Set(rows.map((r) => r.id));
    const merged = [...rows, ...prevRows.filter((r) => !haveIds.has(r.id)).map((r) => ({ ...r, stale: undefined }))];
    const ownerTip = sigErr ? ((cached && cached.tip) || "") : ((Array.isArray(ownerPack) && ownerPack[0] && ownerPack[0].signature) || "");
    try { await env.OTP_KV.put(key, JSON.stringify({ at: sigErr ? ((cached && cached.at) || new Date(0).toISOString()) : new Date().toISOString(), rows: merged, tip: ownerTip }), { expirationTtl: 7 * 86400 }); } catch { /* best effort */ }
    return { rows: merged, stale: false, error: null };
  } catch (e) {
    if (cached && Array.isArray(cached.rows) && cached.rows.length) {
      return { rows: cached.rows.map((r) => ({ ...r, stale: true })), stale: true, error: String(e && e.message || e).slice(0, 80) };
    }
    return { rows: [], stale: false, error: String(e && e.message || e).slice(0, 80) };
  }
}

// Only the prices this coin's rows need (Workers allow 50 subrequests per request; every fetch counts).
async function spotPrices(syms = []) {
  const out = {};
  const want = new Set(syms.map((x) => (x === "CBBTC" ? "BTC" : x)));
  for (const s of ["ETH", "BNB", "SOL", "BTC"]) {
    if (!want.has(s)) continue;
    try {
      const r = await fetch(`https://api.exchange.coinbase.com/products/${s}-USD/ticker`, { headers: { Accept: "application/json", "User-Agent": UA } });
      if (r.ok) { const p = Number((await r.json()).price); if (p > 0) out[s] = p; }
    } catch { /* leave unset; rows still show qty */ }
  }
  if (out.BTC) out.CBBTC = out.BTC;
  if (want.has("USDAILY")) { try { const p = await solTokenUsd("USDAILY"); if (p > 0) out.USDAILY = p; } catch { /* unset */ } }
  return out;
}

// One row per transfer, never grouped. An on-chain transfer is never dropped or merged into another; a DAP wallet order that
// produced the transfer only lends its label (Swap/Withdraw) and price to it. Duplicate sightings of the same transfer from two
// sources (explorer + scan) collapse to one.
export function mergeActivity(rows) {
  const onchain = new Map(), others = new Map();
  const tkey = (t) => [t.chain, lc(t.txHash), t.symbol, t.dir || t.type, round(Number(t.qty) || 0, 6), lc(t.counterparty)].join("|");
  for (const t of rows) {
    if (!t || !t.id) continue;
    if (t.source === "onchain" && t.txHash) { const k = tkey(t); const prev = onchain.get(k); if (!prev || (prev.stale && !t.stale)) onchain.set(k, t); }
    else others.set(t.id, t);
  }
  const byHash = new Map();
  for (const t of onchain.values()) { const k = lc(t.txHash) + ":" + t.symbol; (byHash.get(k) || byHash.set(k, []).get(k)).push(t); }
  for (const [id, t] of [...others]) {
    if (t.source !== "wallet_order" || !t.txHash) continue;
    const hit = byHash.get(lc(t.txHash) + ":" + t.symbol);
    if (!hit) continue;
    others.delete(id);   // the on-chain row(s) stand for it
    for (const o of hit) { o.orderType = o.orderType || t.type; if (o.price == null && t.price != null) { o.price = t.price; o.value = o.value != null ? o.value : round(o.qty * t.price, 2); } }
  }
  return collapseDapAndRh([...others.values(), ...onchain.values()]).sort((a, b) => (b.at < a.at ? -1 : b.at > a.at ? 1 : 0));
}

export async function buildActivity(env, symbol) {
  const sym = canonSymbol(symbol);
  const errors = [];
  const [rhTx, dapOrders, walletOrders, cfg] = await Promise.all([
    loadRhTransactions(env),
    loadJsonList(env, DAP_LIST_KEY),
    loadJsonList(env, WALLET_LIST_KEY),
    loadConfig(env),
  ]);
  const fromRh = rhTx.filter((t) => canonSymbol(t.symbol) === sym);
  const fromDap = dapOrders.map(mapDapOrder).filter((t) => t && canonSymbol(t.symbol) === sym);
  const fromWallet = walletOrders.map(mapWalletOrder).filter((t) => t && canonSymbol(t.symbol) === sym);
  const prices = await spotPrices(sym === "BTC" ? ["BTC", "CBBTC"] : [sym]);
  let addr = cfg && cfg.address;
  if (!addr) {
    try {
      const k = keyAddress(env);
      if (k && k !== "invalid") addr = k;
    } catch { /* no key */ }
  }
  const chainRows = [];
  let chainStale = false, syncing = false, tonSync = null;
  const wantSyms = sym === "BTC" ? ["BTC", "CBBTC"] : [sym];   // the Bitcoin coin: self-custody BTC + cbBTC on Base
  const tokOn = (c) => wantSyms.some((x) => TOKENS[x] && TOKENS[x].addrs && TOKENS[x].addrs[c]);
  if (addr) {
    const wantChains = [];
    if (sym === "ETH" || tokOn("eth")) wantChains.push("eth");
    if (sym === "BNB" || tokOn("bsc")) wantChains.push("bsc");
    if (sym === "ETH" || tokOn("base")) wantChains.push("base");
    // From Cloudflare Workers IPs (tested Dec 9 2026) Binplorer, Ethplorer, Blockscout and Routescan answer 429 (shared-IP rate limits);
    // Blockchair answers. So: archive-RPC balance scan for every EVM asset (state in KV, a slice per request), Blockchair for native
    // ETH on Ethereum (it also sees internal/contract transfers the scan can't attribute), Binplorer only as a last resort for BSC.
    const budget = Math.max(8, Math.floor(38 / Math.max(1, wantChains.length)));
    const scan = async (chain) => {
      const symbols = wantSyms.filter((x) => (x === "ETH" && (chain === "eth" || chain === "base")) || (x === "BNB" && chain === "bsc") || (TOKENS[x] && TOKENS[x].addrs && TOKENS[x].addrs[chain]));
      const want = chain === "eth" ? symbols.filter((x) => x !== "ETH") : symbols;
      if (!want.length) return { rows: [], partial: false, error: null };
      const r = await advanceScan({ chain, address: addr, prices, budget, env, symbols: want });
      if (r.partial) syncing = true;
      return r;
    };
    const packs = await Promise.all(wantChains.map(async (c) => {
      const out = { rows: [], stale: false, error: null };
      if (c === "bsc" || c === "eth") {   // NodeReal: every native + token transfer in ~2 calls (cached 5 minutes)
        const p = await loadChainActivity(env, c, addr, prices, (ch, a, pr) => fetchNodeRealRows(ch, a, pr));
        if (!p.error) return { rows: p.rows, stale: p.stale, error: null };
        out.rows.push(...p.rows); out.stale = p.stale; out.error = p.error;
      }
      if (c === "eth" && wantSyms.includes("ETH")) {
        const p = await loadChainActivity(env, "eth-blockchair", addr, prices, async (ch, a, pr) => { const pk = await fetchBlockchairPack(a); return rowsFromExplorer({ chain: "eth", address: a, ext: pk.ext, intern: pk.intern, token: [], prices: pr }); });
        out.rows.push(...p.rows); if (p.rows.length) out.error = null;
      }
      try {
        const r = await scan(c);
        out.rows.push(...r.rows);
        if (r.rows.length) out.error = null; else if (r.error && !out.rows.length) out.error = r.error;
      } catch (e) { if (!out.rows.length) out.error = String(e && e.message || e).slice(0, 80); }
      if (c === "bsc" && !out.rows.length) {
        const p = await loadChainActivity(env, "bsc-binplorer", addr, prices, (ch, a, pr) => fetchBinplorerBsc(a, pr));
        out.rows.push(...p.rows); if (p.rows.length) out.error = null; if (p.stale) out.stale = true;
      }
      return out;
    }));
    for (const p of packs) {
      if (p.error) errors.push(p.error);
      if (p.stale) chainStale = true;
      // the network's native coin also carries unknown/spam tokens sent to the address (they land in its Requests folder)
      for (const row of p.rows) if (wantSyms.includes(row.symbol) || (row.unknownToken && ((sym === "BNB" && row.chain === "bsc") || (sym === "ETH" && (row.chain === "eth" || row.chain === "base"))))) chainRows.push(row);
    }
  }
  if (sym === "BTC") {
    try {
      const btcAddrs = await btcSelfAddresses(env);
      for (const a of btcAddrs) chainRows.push(...(await fetchBitcoinRows(a, prices.BTC, env)));
    } catch (e) { errors.push(String(e && e.message || e).slice(0, 80)); chainStale = true; }
  }
  if (sym === "DOGE") {   // view-only Dogecoin address: Blockcypher, Blockchair as the fallback (see doge.js); last-good rows kept in KV
    const px = prices.DOGE != null ? prices.DOGE : (await fetchDogePrice()).price;
    // The DOGE card's balance (KV, refreshed every 45s) moves first; a 5-minute history cache made without the newest receive left the Holdings gain/loss a dash.
    let bal = null;
    try { const v = JSON.parse((await env.OTP_KV.get(DOGE_VIEW_KEY)) || "null"); if (v && v.address === DOGE_ADDRESS && Number.isFinite(Number(v.qty))) bal = Number(v.qty); } catch { /* none */ }
    const explains = bal == null ? null : (rows) => Math.abs(dogeRowsNet(rows) - bal) < 1e-6;
    const p = await loadChainActivity(env, "doge", DOGE_ADDRESS, { DOGE: px }, (c, a, pr) => fetchDogeRows(a, pr.DOGE), explains ? { explains } : {});
    if (p.error) errors.push(p.error);
    if (p.stale) chainStale = true;
    for (const row of p.rows) if (row.symbol === "DOGE") chainRows.push(row);
  }
  if ((sym === "TON" || sym === "MISSION" || sym === "BABYDOGE") && TON_ADDRESS) {   // view-only TON address (TonAPI events); TonAPI first, toncenter fallbacks. BABYDOGE: its TON network rows (chain "ton")
    const px = { TON: (await fetchTonPrice()).price, MISSION: null };
    const p = await loadChainActivity(env, "ton", TON_ADDRESS, px, (c, a, pr) => fetchTonRows(a, pr), { failCooldownMs: 45 * 1000 });
    tonSync = p.sync;
    if (p.error) errors.push(p.error);
    if (p.stale) chainStale = true;
    for (const row of p.rows) if (row.symbol === sym) chainRows.push(row);
  }
  if (sym === "XRP") {   // XRP Hot Wallet (self custody, public address): XRPL account_tx; dust rows are flagged for Requests. Coinbase XRP never appears here.
    const p = await loadChainActivity(env, "xrpl", XRP_HOT_ADDRESS, prices, (c, a) => fetchXrpHotRows(a, null));
    if (p.error) errors.push(p.error);
    if (p.stale) chainStale = true;
    for (const row of p.rows) if (row.symbol === "XRP") chainRows.push(row);
  }
  const solAddr = normalizeSolAddress(cfg && cfg.solAddress);
  if (solAddr && (sym === "SOL" || (TOKENS[sym] && TOKENS[sym].solana))) {
    const p = await loadSolActivity(env, solAddr, prices);
    if (p.error) errors.push(p.error);
    if (p.stale) chainStale = true;
    for (const row of p.rows) if (row.symbol === sym) chainRows.push(row);
  }
  let txs = mergeActivity([...fromRh, ...fromDap, ...fromWallet, ...chainRows]);
  let stale = chainStale;
  if (!txs.length || stale) {
    try {
      const last = JSON.parse((await env.OTP_KV.get(LAST_KEY(sym))) || "null");
      if (last && Array.isArray(last.txs) && last.txs.length) {
        stale = true;
        if (!txs.length) { txs = last.txs.map((t) => ({ ...t, stale: true })); }
        else {
          const have = new Set(txs.map((t) => t.id));
          for (const t of last.txs) if (!have.has(t.id)) txs.push({ ...t, stale: true });
          txs = mergeActivity(txs);
        }
      }
    } catch { /* none */ }
  }
  if (txs.length && !stale) {
    try { await env.OTP_KV.put(LAST_KEY(sym), JSON.stringify({ at: new Date().toISOString(), txs }), { expirationTtl: 30 * 86400 }); } catch { /* best effort */ }
  }
  return { symbol: sym, asOf: new Date().toISOString(), txs, stale, errors, address: addr || null, syncing, ...(tonSync ? { tonSync } : {}) };
}

// Self-custody wallet coins that get a receive-time cost basis (XRP has its own in xrp.js). TON is priced from the Coinbase TON-USD candle at the receive;
// TON is priced from the Coinbase TON-USD candle at the receive; $MISSION from its MISSION/TON pool (1-minute candle or the last trade before the receive).
const COST_SYMBOLS = new Set(["BNB", "ETH", "SOL", "BTC", "CBBTC", "DOGE", "SHIB", "PEPE", "BABYDOGE", "USDAILY", "USDC", "TON", "MISSION"]);

export function createActivity({ json }) {
  async function handle(request, url, env, cors) {
    const ns = { ...cors, "Cache-Control": "private, no-store, no-cache" };
    if (url.pathname === "/activity/requests") {   // Requests folder: GET sender list; POST { key, bucket, counterparty } moves one item
      if (request.method === "GET") return json({ requestSenders: await readRequestSenders(env) }, 200, ns);
      if (request.method !== "POST") return json({ error: "not_found" }, 404, cors);
      let b = {};
      try { b = await request.json(); } catch { return json({ error: "bad_json" }, 400, cors); }
      const r = await setChoice(env, b || {});
      return json(r, r.error ? 400 : 200, ns);
    }
    if (request.method !== "GET") return json({ error: "not_found" }, 404, cors);
    const symbol = canonSymbol(url.searchParams.get("symbol") || "");
    if (!/^[A-Z0-9.-]{1,16}$/.test(symbol)) return json({ error: "invalid_symbol" }, 400, cors);
    const body = await buildActivity(env, symbol);
    const tagged = await applyRequests(env, body.txs, { sym: symbol, own: [body.address].filter(Boolean) });
    let costBasis;
    if (COST_SYMBOLS.has(symbol) || symbol === "BTC") {
      try {
        const store = await loadPriceStore(env, symbol);
        const recorded = recordedBuyCosts(await loadJsonList(env, WALLET_LIST_KEY));
        costBasis = await computeCostBasis(tagged.rows, { recorded, store });
        await savePriceStore(env, symbol, store);
      } catch (e) { costBasis = { error: String((e && e.message) || e).slice(0, 80), keys: {} }; }
    }
    return json({ ...body, txs: tagged.rows, requestSenders: tagged.requestSenders, ...(costBasis ? { costBasis } : {}) }, 200, ns);
  }
  return { handle };
}
