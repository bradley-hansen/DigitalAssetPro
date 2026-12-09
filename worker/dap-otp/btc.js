// Bitcoin wallet card (Phase 1: VIEW ONLY). The owner saves a native SegWit address (bc1q / bc1p); this module reads its
// balance and transactions from public explorers (mempool.space, Blockstream as backup) and a BTC/USD price.
// There is NO key, NO signing and NO send path here. The Worker never sees or stores a private key or seed phrase.
// Reads: owner session (same gate as GET /wallet). Changing the address needs a fresh 2FA check (auth.fresh), like the Allow list.

import { applyRequests } from "./requests.js";
import { readBtcXrpBalances, normalizeManualAmount, isCoinbaseHeld, usesLedgerBalance, MAX_WALLET_ADDRS, publicCoinbaseView } from "./coinbase.js";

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
    counterparty: net > 0
      ? ((((tx && tx.vin) || []).find((i) => i && i.prevout && i.prevout.scriptpubkey_address && i.prevout.scriptpubkey_address !== address) || {}).prevout || {}).scriptpubkey_address || null
      : net < 0 ? ((((tx && tx.vout) || []).find((o) => o && o.scriptpubkey_address && o.scriptpubkey_address !== address)) || {}).scriptpubkey_address || null : null,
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


function publicEntry(e) {
  return {
    id: (e && e.id) || "",
    address: (e && e.address) || null,
    heldAt: (e && e.heldAt) || "",
    heldAtLabel: heldAtLabel(e && e.heldAt),
    enteredAmount: (e && e.enteredAmount) || null,
    updatedAt: (e && e.updatedAt) || null,
    addressUrl: (e && e.address) ? ADDR_URL + e.address : "",
  };
}
function publicCfg(cfg, focus) {
  const list = (cfg && cfg.addresses) || [];
  const e = focus || list[0] || null;
  const base = e ? publicEntry(e) : { address: null, heldAt: "", heldAtLabel: "Not set", enteredAmount: null };
  return {
    configured: list.length > 0,
    addresses: list.map(publicEntry),
    address: base.address || null,
    heldAt: base.heldAt || "",
    heldAtLabel: base.heldAtLabel || "Not set",
    enteredAmount: base.enteredAmount || null,
  };
}
function balanceNoteFor(cfg) {
  const place = (cfg && cfg.heldAt && String(cfg.heldAt).trim()) || "the exchange";
  return "Balance held at " + place + "; view it there";
}
function newAddrId() {
  try { return crypto.randomUUID(); } catch { return Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
}
function normalizeEntry(row) {
  const address = normalizeBtcAddress(row && row.address);
  if (!address) return null;
  return {
    id: String((row && row.id) || newAddrId()).slice(0, 64),
    address,
    heldAt: cleanHeldAt(row && row.heldAt) || "",
    enteredAmount: normalizeManualAmount(row && row.enteredAmount).amount || null,
    updatedAt: (row && row.updatedAt) || null,
  };
}
async function loadConfig(env) {
  try {
    const c = JSON.parse((await env.OTP_KV.get(CFG_KEY)) || "null") || {};
    let list = [];
    let migrated = false;
    if (Array.isArray(c.addresses)) {
      for (const row of c.addresses) {
        const e = normalizeEntry(row);
        if (e) list.push(e);
        if (list.length >= MAX_WALLET_ADDRS) break;
      }
    } else if (c.address) {
      const e = normalizeEntry(c);
      if (e) { list = [e]; migrated = true; }
    }
    const updatedAt = c.updatedAt || (list[0] && list[0].updatedAt) || null;
    if (migrated) {
      await env.OTP_KV.put(CFG_KEY, JSON.stringify({ addresses: list, updatedAt: updatedAt || new Date().toISOString() }));
    }
    return { addresses: list, updatedAt };
  } catch { return { addresses: [], updatedAt: null }; }
}
/** Self-custody (non-Coinbase) Bitcoin addresses for the on-chain history. */
export async function btcSelfAddresses(env) {
  const c = await loadConfig(env);
  return (c.addresses || []).filter((e) => e && e.address && !isCoinbaseHeld(e)).map((e) => e.address);
}
async function saveConfig(env, addresses, updatedAt) {
  const at = updatedAt || new Date().toISOString();
  await env.OTP_KV.put(CFG_KEY, JSON.stringify({ addresses, updatedAt: at }));
  return { addresses, updatedAt: at };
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

function usdOf(qty, price) {
  return qty != null && price > 0 ? Math.round(qty * price * 100) / 100 : null;
}
function btcBal(qty) {
  if (qty == null) return null;
  const sats = Math.round(qty * SATS);
  return { btc: qty, confirmedBtc: qty, pendingBtc: 0, totalSats: sats, confirmedSats: sats, pendingSats: 0 };
}

async function readAll(env, cfg) {
  const list = cfg.addresses || [];
  const extras = { ...publicCfg(cfg), chain: "bitcoin", symbol: "BTC", asOf: new Date().toISOString() };
  if (!list.length) return { ...extras, txs: [], errors: [] };

  const wantCb = list.some(isCoinbaseHeld);
  let pack = { ok: false, error: wantCb ? "coinbase_not_configured" : null, btc: null };
  if (wantCb) {
    try { pack = await readBtcXrpBalances(env); } catch { pack = { ok: false, error: "coinbase_unreachable", btc: null }; }
  }
  const cbAmt = pack.ok && pack.btc && Number.isFinite(pack.btc.amount) ? pack.btc.amount : null;
  const coinbase = wantCb ? publicCoinbaseView(pack, "btc") : null;

  const rows = [];
  const allTxs = [];
  const errors = [];
  let stale = false;
  let total = 0;
  let haveTotal = false;
  let cbCounted = false;
  let price = null;

  for (const e of list) {
    const row = { ...publicEntry(e), canSetAmount: false, balance: null, valueUsd: null, balanceSource: null, balanceLabel: null, balanceHeldElsewhere: false, balanceNote: null, txs: [], errors: [] };
    if (isCoinbaseHeld(e)) {
      row.balanceHeldElsewhere = true;
      row.balanceNote = balanceNoteFor(e);
      if (cbAmt != null) {
        row.balanceSource = "coinbase";
        row.balanceLabel = "from Coinbase";
        if (!cbCounted) {
          row.balance = btcBal(cbAmt);
          row.showsCoinbaseTotal = true;
          total += cbAmt; haveTotal = true; cbCounted = true;
        } else {
          row.includedInCoinbaseTotal = true;
        }
      } else if (e.enteredAmount != null) {
        row.balance = btcBal(e.enteredAmount);
        row.balanceSource = "entered";
        row.balanceLabel = "Entered by you";
        row.canSetAmount = true;
        total += e.enteredAmount; haveTotal = true;
      } else {
        row.canSetAmount = true;
      }
    } else if (!usesLedgerBalance(e)) {
      row.balanceHeldElsewhere = true;
      row.balanceNote = balanceNoteFor(e);
      if (e.enteredAmount != null) {
        row.balance = btcBal(e.enteredAmount);
        row.balanceSource = "entered";
        row.balanceLabel = "Entered by you";
        row.canSetAmount = true;
        total += e.enteredAmount; haveTotal = true;
      } else {
        row.canSetAmount = true;
      }
    } else {
      const v = await readView(env, e.address);
      if (!(price > 0) && v.priceUsd > 0) price = v.priceUsd;
      row.balance = v.balance || null;
      row.valueUsd = v.valueUsd;
      row.balanceSource = v.balance && v.balance.btc != null ? "ledger" : null;
      row.txs = v.txs || [];
      row.errors = v.errors || [];
      if (v.errors && v.errors.length) errors.push(...v.errors);
      if (v.stale) stale = true;
      if (v.balance && v.balance.btc != null) { total += v.balance.btc; haveTotal = true; }
      for (const tx of row.txs) allTxs.push({ ...tx, address: e.address });
    }
    rows.push(row);
  }
  if (!(price > 0) && haveTotal) {
    try { price = await btcPrice(); } catch { price = null; }
  }
  for (const row of rows) {
    const qty = row.balance && row.balance.btc;
    if (row.valueUsd == null && qty != null) row.valueUsd = usdOf(qty, price);
  }
  allTxs.sort((a, b) => String(b.at || "9") < String(a.at || "9") ? -1 : 1);
  const first = rows[0];
  const labels = [...new Set(rows.map((r) => r.balanceLabel).filter(Boolean))];
  return {
    ...extras,
    addresses: rows,
    address: first.address,
    heldAt: first.heldAt,
    heldAtLabel: first.heldAtLabel,
    addressUrl: first.addressUrl,
    balance: haveTotal ? btcBal(total) : null,
    priceUsd: price > 0 ? price : null,
    valueUsd: haveTotal ? usdOf(total, price) : null,
    balanceSource: labels.length === 1 ? rows.find((r) => r.balanceLabel).balanceSource : (haveTotal ? "combined" : null),
    balanceLabel: labels.length === 1 ? labels[0] : (labels.length > 1 ? labels.join(" + ") : null),
    canSetAmount: rows.some((r) => r.canSetAmount),
    coinbase,
    txs: allTxs.slice(0, VIEW_TXS),
    errors: [...new Set(errors)],
    stale,
    balanceHeldElsewhere: rows.every((r) => r.balanceHeldElsewhere),
    balanceNote: haveTotal ? null : (rows.find((r) => r.balanceNote) || {}).balanceNote || null,
  };
}

export function createBtcRoutes({ json, rateLimit }) {
  async function handle(request, url, env, cors, auth) {
    const path = url.pathname.replace(/\/$/, "");
    const a = await auth.user(request);
    if (a.response) return a.response;
    const corsNs = { ...cors, "Cache-Control": "private, no-store, no-cache" };

    if (path === "/wallet/btc" && request.method === "GET") {
      const cfg = await loadConfig(env);
      if (!(cfg.addresses && cfg.addresses.length)) return json({ ...publicCfg(cfg), txs: [], errors: [] }, 200, corsNs);
      if (url.searchParams.get("config") === "1") return json({ ...publicCfg(cfg), updatedAt: cfg.updatedAt }, 200, corsNs);
      const view = await readAll(env, cfg);
      try {   // Requests folder: dust / look-alike senders (see requests.js)
        const t = await applyRequests(env, view.txs || [], { chain: "bitcoin", sym: "BTC", own: (cfg.addresses || []).map((e) => e.address) });
        return json({ ...view, txs: t.rows, requestSenders: t.requestSenders }, 200, corsNs);
      } catch { return json(view, 200, corsNs); }
    }

    if (path === "/wallet/btc/activity" && request.method === "GET") {
      const cfg = await loadConfig(env);
      if (!(cfg.addresses && cfg.addresses.length)) return json({ ...publicCfg(cfg), txs: [], heldAt: "", heldAtLabel: "Not set", errors: [] }, 200, corsNs);
      const ledger = (cfg.addresses || []).filter(usesLedgerBalance);
      if (!ledger.length) {
        return json({ ...publicCfg(cfg), chain: "bitcoin", symbol: "BTC", txs: [], errors: [], stale: false, truncated: false, balanceHeldElsewhere: true, balanceNote: balanceNoteFor(cfg.addresses[0]) }, 200, corsNs);
      }
      const all = [];
      const errors = [];
      let truncated = false;
      for (const e of ledger) {
        const act = await readActivity(env, e.address);
        for (const tx of (act.txs || [])) all.push({ ...tx, address: e.address, heldAt: e.heldAt || "" });
        errors.push(...(act.errors || []));
        if (act.truncated) truncated = true;
      }
      all.sort((a, b) => String(b.at || "") < String(a.at || "") ? -1 : 1);
      return json({ ...publicCfg(cfg), address: ledger[0].address, heldAt: ledger[0].heldAt || "", heldAtLabel: heldAtLabel(ledger[0].heldAt), chain: "bitcoin", symbol: "BTC", asOf: new Date().toISOString(), txs: all, errors: [...new Set(errors)], truncated }, 200, corsNs);
    }

    if (path === "/wallet/btc/address" && request.method === "POST") {
      if (!(await rateLimit(env, "btc-address:" + a.payload.sub, 20, 3600))) return json({ error: "rate_limited" }, 429, cors);
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const cur = await loadConfig(env);
      const list = (cur.addresses || []).slice();
      const addrIn = body && body.address !== undefined;
      const heldIn = body && body.heldAt !== undefined;
      const idIn = !!(body && body.id);
      const removing = !!(body && (body.remove === true || (addrIn && (body.address === null || body.address === ""))));
      if (!addrIn && !heldIn && !removing && !idIn) return json({ error: "nothing_to_change" }, 400, cors);

      if (removing) {
        const idx = idIn ? list.findIndex((e) => e.id === body.id) : (list.length === 1 ? 0 : -1);
        if (idx < 0) return json({ error: "invalid_btc_address" }, 400, cors);
        if (!auth.fresh) return json({ error: "totp_not_configured" }, 503, cors);
        const f = await auth.fresh(request, a.payload, body);
        if (f.response) return f.response;
        const removed = list[idx];
        list.splice(idx, 1);
        const next = await saveConfig(env, list);
        memo.clear();
        return json({ ok: true, ...publicCfg(next), removedId: removed.id, updatedAt: next.updatedAt, ...(f.sess || {}) }, 200, corsNs);
      }

      let address = null;
      if (addrIn) {
        const raw = body.address;
        if (typeof raw !== "string") return json({ error: "invalid_btc_address" }, 400, cors);
        const t = raw.trim();
        if (/^(1|3)[1-9A-HJ-NP-Za-km-z]{25,40}$/.test(t)) return json({ error: "btc_not_segwit" }, 400, cors);
        if (/^0x/i.test(t) || /^(tb1|bcrt1)/i.test(t)) return json({ error: "invalid_btc_address" }, 400, cors);
        address = normalizeBtcAddress(t);
        if (!address) return json({ error: "invalid_btc_address" }, 400, cors);
      }

      let idx = -1;
      if (idIn) idx = list.findIndex((e) => e.id === body.id);
      else if (address) idx = list.findIndex((e) => e.address === address);
      else if (list.length === 1 && heldIn) idx = 0;

      if (idx < 0) {
        if (!address) return json({ error: "invalid_btc_address" }, 400, cors);
        if (list.some((e) => e.address === address)) return json({ error: "duplicate_address", hint: "That Bitcoin address is already in your list. Edit it instead." }, 400, cors);
        if (list.length >= MAX_WALLET_ADDRS) return json({ error: "too_many_addresses", hint: "You can save up to " + MAX_WALLET_ADDRS + " Bitcoin addresses." }, 400, cors);
        if (!auth.fresh) return json({ error: "totp_not_configured" }, 503, cors);
        const f = await auth.fresh(request, a.payload, body);
        if (f.response) return f.response;
        const heldAt = heldIn ? (cleanHeldAt(body.heldAt) || "") : "";
        const entry = { id: newAddrId(), address, heldAt, enteredAmount: null, updatedAt: new Date().toISOString() };
        list.push(entry);
        const next = await saveConfig(env, list, entry.updatedAt);
        memo.clear();
        return json({ ok: true, ...publicCfg(next, entry), updatedAt: next.updatedAt, ...(f.sess || {}) }, 200, corsNs);
      }

      const e = list[idx];
      const nextAddr = address || e.address;
      const nextHeld = heldIn ? ((cleanHeldAt(body.heldAt) || "") || (!idIn ? (e.heldAt || "") : "")) : (e.heldAt || "");
      if (nextAddr === e.address && nextHeld === (e.heldAt || "")) return json({ error: "nothing_to_change" }, 400, cors);
      if (nextAddr !== e.address && list.some((x, i) => i !== idx && x.address === nextAddr)) return json({ error: "duplicate_address", hint: "That Bitcoin address is already in your list. Edit it instead." }, 400, cors);
      if (!auth.fresh) return json({ error: "totp_not_configured" }, 503, cors);
      const f = await auth.fresh(request, a.payload, body);
      if (f.response) return f.response;
      const entry = {
        id: e.id, address: nextAddr, heldAt: nextHeld,
        enteredAmount: nextAddr === e.address ? (e.enteredAmount || null) : null,
        updatedAt: new Date().toISOString(),
      };
      list[idx] = entry;
      const next = await saveConfig(env, list, entry.updatedAt);
      memo.clear();
      return json({ ok: true, ...publicCfg(next, entry), updatedAt: next.updatedAt, ...(f.sess || {}) }, 200, corsNs);
    }

    if (path === "/wallet/btc/amount" && request.method === "POST") {
      if (!(await rateLimit(env, "btc-amount:" + a.payload.sub, 20, 3600))) return json({ error: "rate_limited" }, 429, cors);
      const cur = await loadConfig(env);
      const list = (cur.addresses || []).slice();
      if (!list.length) return json({ error: "invalid_btc_address" }, 400, cors);
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const idx = body.id ? list.findIndex((e) => e.id === body.id) : (list.length === 1 ? 0 : -1);
      if (idx < 0) return json({ error: "invalid_btc_address", hint: "Choose which address this amount is for." }, 400, cors);
      const parsed = normalizeManualAmount(body && body.amount);
      if (parsed.error) return json({ error: parsed.error, hint: "Enter a positive Bitcoin amount, up to 8 decimal places." }, 400, cors);
      if (parsed.amount === (list[idx].enteredAmount || null)) return json({ error: "nothing_to_change" }, 400, cors);
      if (!auth.fresh) return json({ error: "totp_not_configured" }, 503, cors);
      const f = await auth.fresh(request, a.payload, body);
      if (f.response) return f.response;
      const entry = { ...list[idx], enteredAmount: parsed.amount, updatedAt: new Date().toISOString() };
      list[idx] = entry;
      const next = await saveConfig(env, list, entry.updatedAt);
      memo.clear();
      return json({ ok: true, ...publicCfg(next, entry), enteredAmount: entry.enteredAmount, updatedAt: next.updatedAt, ...(f.sess || {}) }, 200, corsNs);
    }

    return json({ error: "not_found" }, 404, cors);
  }
  return { handle };
}
