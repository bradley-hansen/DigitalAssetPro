// Bitcoin wallet card (Phase 1: VIEW ONLY). The owner saves a native SegWit address (bc1q / bc1p); this module reads its
// balance and transactions from public explorers (mempool.space, Blockstream as backup) and a BTC/USD price.
// There is NO key, NO signing and NO send path here. The Worker never sees or stores a private key or seed phrase.
// Reads: owner session (same gate as GET /wallet). Changing the address needs a fresh 2FA check (auth.fresh), like the Allow list.

import { readBtcXrpBalances, normalizeManualAmount, usesCoinbaseBalance } from "./coinbase.js";

const CFG_KEY = "wallet:btc-config";
const LAST_KEY = "wallet:btc-last";
const UA = "DigitalAssetPro/1.0 (+https://digitalassetpro.io)";
const EXPLORERS = ["https://mempool.space/api", "https://blockstream.info/api"];
const TX_URL = "https://mempool.space/tx/";
const ADDR_URL = "https://mempool.space/address/";
const SATS = 1e8;
const VIEW_TXS = 10;
const MAX_ACTIVITY_PAGES = 12;           // 25 confirmed txs per page
const MAX_ACTIVITY_TXS = 300;

export function cleanHeldAt(raw) {
  if (raw == null) return null;
  return String(raw).replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
}
export function heldAtLabel(s) { return (s && String(s).trim()) ? String(s).trim() : "Not set"; }


/* ------------------------------ address validation (BIP173 bech32 / BIP350 bech32m) ------------------------------ */
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
const hrpExpand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0;
  const out = [], maxv = (1 << to) - 1;
  for (const v of data) {
    if (v < 0 || (v >> from) !== 0) return null;
    acc = (acc << from) | v; bits += from;
    while (bits >= to) { bits -= to; out.push((acc >> bits) & maxv); }
  }
  if (pad) { if (bits > 0) out.push((acc << (to - bits)) & maxv); }
  else if (bits >= from || ((acc << (to - bits)) & maxv)) return null;
  return out;
}

/** Returns the normalized (lowercase) mainnet address, or null. Accepts only native SegWit: v0 (bc1q…, 20 or 32 byte program) and v1 taproot (bc1p…, 32 bytes). */
export function normalizeBtcAddress(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s || s.length > 90) return null;
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) return null;   // mixed case is invalid
  const a = s.toLowerCase();
  const pos = a.lastIndexOf("1");
  if (pos !== 2 || a.slice(0, 2) !== "bc") return null;              // hrp "bc" only (mainnet); testnet tb1 / regtest bcrt1 are rejected
  const dataPart = a.slice(3);
  if (dataPart.length < 7) return null;
  const data = [];
  for (const c of dataPart) { const i = CHARSET.indexOf(c); if (i < 0) return null; data.push(i); }
  const ver = data[0];
  if (ver > 16) return null;
  const chk = polymod([...hrpExpand("bc"), ...data]);
  if (ver === 0 ? chk !== 1 : chk !== 0x2bc830a3) return null;       // v0 = bech32, v1+ = bech32m
  const prog = convertBits(data.slice(1, -6), 5, 8, false);
  if (!prog) return null;
  if (ver === 0 && prog.length !== 20 && prog.length !== 32) return null;
  if (ver === 1 && prog.length !== 32) return null;                  // only taproot among the later versions
  if (ver > 1) return null;
  return a;
}

/* ------------------------------ explorer reads ------------------------------ */
async function getJson(url, timeoutMs = 9000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { Accept: "application/json", "User-Agent": UA }, signal: ctl.signal });
    if (!r.ok) throw new Error("http_" + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}
async function explorerGet(path) {
  let last;
  for (const base of EXPLORERS) {
    try { return await getJson(base + path); } catch (e) { last = e; }
  }
  throw last || new Error("explorer_unavailable");
}

export function balanceFromAddressInfo(info) {
  const c = info && info.chain_stats || {}, m = info && info.mempool_stats || {};
  const confirmed = (Number(c.funded_txo_sum) || 0) - (Number(c.spent_txo_sum) || 0);
  const pending = (Number(m.funded_txo_sum) || 0) - (Number(m.spent_txo_sum) || 0);
  return { confirmedSats: confirmed, pendingSats: pending, totalSats: confirmed + pending };
}

/** Net effect of one Esplora tx on one address. direction: in | out | self. sats is always >= 0 (for "out" it includes the network fee). */
export function summarizeTx(tx, address) {
  let received = 0, spent = 0;
  for (const o of (tx && tx.vout) || []) if (o && o.scriptpubkey_address === address) received += Number(o.value) || 0;
  for (const i of (tx && tx.vin) || []) if (i && i.prevout && i.prevout.scriptpubkey_address === address) spent += Number(i.prevout.value) || 0;
  const net = received - spent;
  const st = (tx && tx.status) || {};
  const confirmed = !!st.confirmed;
  return {
    txid: String(tx && tx.txid || ""),
    direction: net > 0 ? "in" : (net < 0 ? "out" : "self"),
    sats: Math.abs(net),
    btc: Math.abs(net) / SATS,
    feeSats: spent > 0 ? (Number(tx && tx.fee) || 0) : 0,
    confirmed,
    at: confirmed && st.block_time ? new Date(st.block_time * 1000).toISOString() : null,
    blockHeight: confirmed ? (st.block_height || null) : null,
    explorerUrl: TX_URL + encodeURIComponent(String(tx && tx.txid || "")),
  };
}

let priceMemo = { at: 0, v: null };
async function btcPrice() {
  if (priceMemo.v && Date.now() - priceMemo.at < 30000) return priceMemo.v;
  let p = null;
  try { const d = await getJson("https://api.exchange.coinbase.com/products/BTC-USD/ticker", 6000); p = Number(d.price); } catch { /* next */ }
  if (!(p > 0)) {
    try { const d = await getJson("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd", 6000); p = Number(d && d.bitcoin && d.bitcoin.usd); } catch { /* none */ }
  }
  if (p > 0) priceMemo = { at: Date.now(), v: p };
  return p > 0 ? p : (priceMemo.v || null);
}

let histMemo = { at: 0, rows: null };
async function priceHistory() {
  if (histMemo.rows && Date.now() - histMemo.at < 6 * 3600 * 1000) return histMemo.rows;
  try {
    const d = await getJson("https://mempool.space/api/v1/historical-price?currency=USD", 15000);
    const rows = (d.prices || []).map((r) => [Number(r.time), Number(r.USD)]).filter((r) => r[0] > 0 && r[1] > 0).sort((a, b) => a[0] - b[0]);
    if (rows.length) histMemo = { at: Date.now(), rows };
  } catch { /* leave USD unknown */ }
  return histMemo.rows || [];
}
/** USD price at a time: the latest hourly point at or before it, only if within 36h (otherwise unknown, never guessed). */
export function priceAt(rows, iso) {
  const t = Date.parse(iso) / 1000;
  if (!Number.isFinite(t) || !rows || !rows.length) return null;
  let lo = 0, hi = rows.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (rows[mid][0] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  if (best < 0 || t - rows[best][0] > 36 * 3600) return null;
  return rows[best][1];
}

async function loadConfig(env) {
  try {
    const c = JSON.parse((await env.OTP_KV.get(CFG_KEY)) || "null") || {};
    const address = normalizeBtcAddress(c.address);
    const heldAt = address ? (cleanHeldAt(c.heldAt) || "") : "";
    const entered = address ? (normalizeManualAmount(c.enteredAmount).amount || null) : null;
    return { address: address || null, heldAt, enteredAmount: entered, updatedAt: c.updatedAt || null };
  } catch { return { address: null, heldAt: "", enteredAmount: null, updatedAt: null }; }
}

const memo = new Map();
async function readView(env, address) {
  const hit = memo.get(address);
  if (hit && Date.now() - hit.at < 20000) return hit.v;
  const errors = [];
  let info = null, txs = null;
  const [i, t, price] = await Promise.all([
    explorerGet("/address/" + address).catch(() => null),
    explorerGet("/address/" + address + "/txs").catch(() => null),
    btcPrice().catch(() => null),
  ]);
  info = i; txs = Array.isArray(t) ? t : null;
  if (!info) errors.push("balance");
  if (!txs) errors.push("transactions");
  if (!(price > 0)) errors.push("price");
  let last = null;
  try { last = JSON.parse((await env.OTP_KV.get(LAST_KEY)) || "null"); } catch { last = null; }
  if (last && last.address !== address) last = null;
  const bal = info ? balanceFromAddressInfo(info) : (last && last.balance) || null;
  const rows = txs ? txs.map((x) => summarizeTx(x, address)).sort((a, b) => (b.at || "9") < (a.at || "9") ? -1 : 1).slice(0, VIEW_TXS) : ((last && last.txs) || []);
  const px = price > 0 ? price : (last && last.priceUsd) || null;
  const stale = errors.includes("balance") || errors.includes("transactions") || errors.includes("price");
  const v = {
    configured: true, address, addressUrl: ADDR_URL + address, asOf: new Date().toISOString(),
    balance: bal ? { ...bal, btc: bal.totalSats / SATS, confirmedBtc: bal.confirmedSats / SATS, pendingBtc: bal.pendingSats / SATS } : null,
    priceUsd: px, valueUsd: bal && px ? Math.round(bal.totalSats / SATS * px * 100) / 100 : null,
    txs: rows, errors, stale: stale && !!last,
  };
  if (!errors.length) {
    const snap = JSON.stringify({ address, balance: bal, txs: rows, priceUsd: px });
    if (!last || JSON.stringify({ address: last.address, balance: last.balance, txs: last.txs, priceUsd: last.priceUsd }) !== snap) await env.OTP_KV.put(LAST_KEY, snap);
    memo.set(address, { at: Date.now(), v });
  }
  return v;
}

/** All of the address's transactions (confirmed first-seen order, newest first) with the historical USD value of each, for the Taxes page. */
async function readActivity(env, address) {
  const errors = [];
  let all = [];
  try {
    const first = await explorerGet("/address/" + address + "/txs");
    all = Array.isArray(first) ? first.slice() : [];
    let pages = 1;
    let confirmed = all.filter((x) => x.status && x.status.confirmed);
    while (confirmed.length >= 25 && pages < MAX_ACTIVITY_PAGES && all.length < MAX_ACTIVITY_TXS) {
      const lastSeen = confirmed[confirmed.length - 1].txid;
      const next = await explorerGet("/address/" + address + "/txs/chain/" + lastSeen);
      if (!Array.isArray(next) || !next.length) break;
      all = all.concat(next);
      confirmed = next.filter((x) => x.status && x.status.confirmed);
      pages++;
      if (next.length < 25) break;
    }
  } catch { errors.push("transactions"); }
  const hist = await priceHistory();
  if (!hist.length) errors.push("price_history");
  const seen = new Set();
  const txs = [];
  for (const raw of all) {
    const s = summarizeTx(raw, address);
    if (!s.txid || seen.has(s.txid)) continue;
    seen.add(s.txid);
    const px = s.at ? priceAt(hist, s.at) : null;
    txs.push({ ...s, priceUsd: px, usd: px != null ? Math.round(s.btc * px * 100) / 100 : null });
  }
  return { configured: true, asOf: new Date().toISOString(), txs, errors, truncated: all.length >= MAX_ACTIVITY_TXS };
}

/** Test hook: forget the short in-memory caches. */
export function resetBtcMemo() { memo.clear(); priceMemo = { at: 0, v: null }; histMemo = { at: 0, rows: null }; }

async function applyBtcExternalBalance(env, cfg, view) {
  const entered = cfg.enteredAmount || null;
  const out = {
    ...view,
    heldAt: cfg.heldAt || "",
    heldAtLabel: heldAtLabel(cfg.heldAt),
    enteredAmount: entered,
    canSetAmount: false,
    balanceSource: view.balanceSource || (view.balance ? "ledger" : null),
    balanceLabel: view.balanceLabel || null,
    coinbase: null,
  };
  if (!usesCoinbaseBalance(cfg)) return out;
  let pack = { ok: false, error: "coinbase_not_configured", btc: null };
  try { pack = await readBtcXrpBalances(env); } catch { pack = { ok: false, error: "coinbase_unreachable", btc: null }; }
  out.coinbase = { ok: !!pack.ok, error: pack.ok ? ((pack.btc && Number.isFinite(pack.btc.amount)) ? null : "no_account") : (pack.error || "coinbase_error") };
  const cbAmt = pack.ok && pack.btc && Number.isFinite(pack.btc.amount) ? pack.btc.amount : null;
  const price = out.priceUsd;
  if (cbAmt != null) {
    out.balance = { btc: cbAmt, confirmedBtc: cbAmt, pendingBtc: 0, totalSats: Math.round(cbAmt * SATS), confirmedSats: Math.round(cbAmt * SATS), pendingSats: 0 };
    out.valueUsd = price > 0 ? Math.round(cbAmt * price * 100) / 100 : null;
    out.balanceSource = "coinbase";
    out.balanceLabel = "from Coinbase";
    out.canSetAmount = false;
    return out;
  }
  if (out.balance && out.balance.btc != null) {
    out.balanceSource = "ledger";
    return out;
  }
  if (entered != null) {
    out.balance = { btc: entered, confirmedBtc: entered, pendingBtc: 0, totalSats: Math.round(entered * SATS), confirmedSats: Math.round(entered * SATS), pendingSats: 0 };
    out.valueUsd = price > 0 ? Math.round(entered * price * 100) / 100 : null;
    out.balanceSource = "entered";
    out.balanceLabel = "Entered by you";
    out.canSetAmount = true;
    return out;
  }
  out.canSetAmount = true;
  return out;
}

export function createBtcRoutes({ json, rateLimit }) {
  async function handle(request, url, env, cors, auth) {
    const path = url.pathname.replace(/\/$/, "");
    const a = await auth.user(request);
    if (a.response) return a.response;
    const corsNs = { ...cors, "Cache-Control": "private, no-store, no-cache" };

    if (path === "/wallet/btc" && request.method === "GET") {
      const cfg = await loadConfig(env);
      if (!cfg.address) return json({ configured: false, address: null, heldAt: "", heldAtLabel: "Not set", txs: [], errors: [] }, 200, corsNs);
      if (url.searchParams.get("config") === "1") return json({ configured: true, address: cfg.address, heldAt: cfg.heldAt || "", heldAtLabel: heldAtLabel(cfg.heldAt), updatedAt: cfg.updatedAt }, 200, corsNs);
      const view = await readView(env, cfg.address);
      return json(await applyBtcExternalBalance(env, cfg, view), 200, corsNs);
    }

    if (path === "/wallet/btc/activity" && request.method === "GET") {
      const cfg = await loadConfig(env);
      if (!cfg.address) return json({ configured: false, txs: [], heldAt: "", heldAtLabel: "Not set", errors: [] }, 200, corsNs);
      const act = await readActivity(env, cfg.address);
      return json({ ...act, address: cfg.address, heldAt: cfg.heldAt || "", heldAtLabel: heldAtLabel(cfg.heldAt), chain: "bitcoin", symbol: "BTC" }, 200, corsNs);
    }

    if (path === "/wallet/btc/address" && request.method === "POST") {
      if (!(await rateLimit(env, "btc-address:" + a.payload.sub, 20, 3600))) return json({ error: "rate_limited" }, 429, cors);
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const cur = await loadConfig(env);
      const addrIn = body && body.address !== undefined;
      const heldIn = body && body.heldAt !== undefined;
      if (!addrIn && !heldIn) return json({ error: "nothing_to_change" }, 400, cors);
      let address = cur.address;
      if (addrIn) {
        const raw = body.address;
        if (raw === null || raw === "") address = null;
        else {
          if (typeof raw !== "string") return json({ error: "invalid_btc_address" }, 400, cors);
          const t = raw.trim();
          if (/^(1|3)[1-9A-HJ-NP-Za-km-z]{25,40}$/.test(t)) return json({ error: "btc_not_segwit" }, 400, cors);
          if (/^0x/i.test(t) || /^(tb1|bcrt1)/i.test(t)) return json({ error: "invalid_btc_address" }, 400, cors);
          address = normalizeBtcAddress(t);
          if (!address) return json({ error: "invalid_btc_address" }, 400, cors);
        }
      }
      let heldAt = cur.heldAt || "";
      if (heldIn) heldAt = cleanHeldAt(body.heldAt) || "";
      if (!address) heldAt = addrIn ? "" : heldAt;
      if (address === cur.address && heldAt === (cur.heldAt || "")) return json({ error: "nothing_to_change" }, 400, cors);
      if (!address && !cur.address) return json({ error: "nothing_to_change" }, 400, cors);
      if (!auth.fresh) return json({ error: "totp_not_configured" }, 503, cors);
      const f = await auth.fresh(request, a.payload, body);
      if (f.response) return f.response;
      const next = { address, heldAt, enteredAmount: address ? (cur.enteredAmount || null) : null, updatedAt: new Date().toISOString() };
      await env.OTP_KV.put(CFG_KEY, JSON.stringify(next));
      memo.clear();
      return json({ ok: true, configured: !!address, address, heldAt, heldAtLabel: heldAtLabel(heldAt), updatedAt: next.updatedAt, ...(f.sess || {}) }, 200, corsNs);
    }

    if (path === "/wallet/btc/amount" && request.method === "POST") {
      if (!(await rateLimit(env, "btc-amount:" + a.payload.sub, 20, 3600))) return json({ error: "rate_limited" }, 429, cors);
      const cur = await loadConfig(env);
      if (!cur.address) return json({ error: "invalid_btc_address" }, 400, cors);
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const parsed = normalizeManualAmount(body && body.amount);
      if (parsed.error) return json({ error: parsed.error, hint: "Enter a positive Bitcoin amount, up to 8 decimal places." }, 400, cors);
      if (parsed.amount === (cur.enteredAmount || null)) return json({ error: "nothing_to_change" }, 400, cors);
      if (!auth.fresh) return json({ error: "totp_not_configured" }, 503, cors);
      const f = await auth.fresh(request, a.payload, body);
      if (f.response) return f.response;
      const next = { address: cur.address, heldAt: cur.heldAt || "", enteredAmount: parsed.amount, updatedAt: new Date().toISOString() };
      await env.OTP_KV.put(CFG_KEY, JSON.stringify(next));
      memo.clear();
      return json({ ok: true, configured: true, address: next.address, heldAt: next.heldAt, heldAtLabel: heldAtLabel(next.heldAt), enteredAmount: next.enteredAmount, updatedAt: next.updatedAt, ...(f.sess || {}) }, 200, corsNs);
    }

    return json({ error: "not_found" }, 404, cors);
  }
  return { handle };
}
