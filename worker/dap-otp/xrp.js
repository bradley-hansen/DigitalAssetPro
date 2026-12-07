// XRP wallet card (VIEW ONLY). The owner saves a destination-tag-free classic r-address
// (it may be a Coinbase deposit address; this is not assumed to be a key he generated here).
// Balance and transactions come from public XRPL servers. There is NO key, NO signing and NO send path.
// Changing the address or the "Held at" label needs a fresh 2FA check (auth.fresh), like the Bitcoin address.
// This module is never connected to any XRP account until the owner pastes an address. No default address.

import { readBtcXrpBalances, normalizeManualAmount, isCoinbaseHeld, usesLedgerBalance, MAX_WALLET_ADDRS } from "./coinbase.js";

const CFG_KEY = "wallet:xrp-config";
const LAST_KEY = "wallet:xrp-last";
const UA = "DigitalAssetPro/1.0 (+https://digitalassetpro.io)";
const RPCS = ["https://xrplcluster.com", "https://xrpl.ws"];
const TX_URL = "https://xrpscan.com/tx/";
const ADDR_URL = "https://xrpscan.com/account/";
const DROPS = 1e6;
const VIEW_TXS = 10;
const MAX_ACTIVITY_TXS = 300;
const ALPHA = "rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz";


export function cleanHeldAt(raw) {
  if (raw == null) return null; // "not provided"
  const s = String(raw).replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
  return s;
}
export function heldAtLabel(s) { return (s && String(s).trim()) ? String(s).trim() : "Not set"; }

function b58decode(s) {
  const bytes = [];
  for (const c of s) {
    const v = ALPHA.indexOf(c);
    if (v < 0) return null;
    let acc = v;
    for (let i = bytes.length - 1; i >= 0; i--) {
      acc += bytes[i] * 58;
      bytes[i] = acc & 0xff;
      acc >>= 8;
    }
    while (acc > 0) { bytes.unshift(acc & 0xff); acc >>= 8; }
  }
  let pad = 0;
  for (const c of s) { if (c === ALPHA[0]) pad++; else break; }
  return new Uint8Array(pad + bytes.length).fill(0, 0, pad).map((_, i) => (i < pad ? 0 : bytes[i - pad]));
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** Classic mainnet r-address only (tag-free). Returns the address string, or null. X-addresses and tagged forms are rejected via classifyXrpAddress. */
export async function normalizeXrpAddress(raw) {
  const c = await classifyXrpAddress(raw);
  return c.address || null;
}

export function normalizeXrpMemo(raw) {
  if (raw == null) return { memo: "" };
  const s = String(raw).trim();
  if (!s) return { memo: "" };
  if (!/^\d+$/.test(s)) return { error: "invalid_xrp_memo" };
  let n;
  try { n = BigInt(s); } catch { return { error: "invalid_xrp_memo" }; }
  if (n < 0n || n > 4294967295n) return { error: "invalid_xrp_memo" };
  return { memo: n.toString() };
}

export function splitXrpAddressInput(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return { address: "", memo: "" };
  const colon = /^(r[1-9A-HJ-NP-Za-km-z]+):(\d+)$/.exec(s);
  if (colon) return { address: colon[1], memo: colon[2] };
  const q = /^(r[1-9A-HJ-NP-Za-km-z]+)\?(.+)$/.exec(s);
  if (q) {
    try {
      const params = new URLSearchParams(q[2]);
      const dt = params.get("dt") || params.get("destinationTag") || params.get("destination_tag") || "";
      if (dt !== "") return { address: q[1], memo: dt };
    } catch { /* fall through */ }
  }
  return { address: s, memo: "" };
}

export async function parseXrpDestination(addressRaw, memoRaw) {
  const s = String(addressRaw == null ? "" : addressRaw).trim();
  if (/^[XT][1-9A-HJ-NP-Za-km-z]{20,}$/.test(s)) return { error: "xrp_xaddress" };
  const split = splitXrpAddressInput(s);
  if (/^[XT][1-9A-HJ-NP-Za-km-z]{20,}$/.test(split.address)) return { error: "xrp_xaddress" };
  const fromAddr = normalizeXrpMemo(split.memo);
  if (fromAddr.error) return fromAddr;
  const fromField = normalizeXrpMemo(memoRaw);
  if (fromField.error) return fromField;
  if (fromAddr.memo && fromField.memo && fromAddr.memo !== fromField.memo) return { error: "xrp_memo_mismatch" };
  if (!split.address && !fromField.memo && !fromAddr.memo) return { address: "", memo: "" };
  const c = await classifyXrpAddress(split.address);
  if (c.error) return c;
  return { address: c.address, memo: fromField.memo || fromAddr.memo || "" };
}

function memoHint(err) {
  if (err === "xrp_xaddress") return "Use the classic r-address and enter the destination tag in the Memo field. X-addresses are not accepted.";
  if (err === "invalid_xrp_memo") return "Memo / destination tag must be digits only, from 0 to 4294967295.";
  if (err === "xrp_memo_mismatch") return "The memo in the address and the Memo field don't match.";
  return "";
}

export async function classifyXrpAddress(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return { error: "invalid_xrp_address" };
  if (/^[XT][1-9A-HJ-NP-Za-km-z]{20,}$/.test(s)) return { error: "xrp_xaddress" };
  if (!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(s)) return { error: "invalid_xrp_address" };
  const dec = b58decode(s);
  if (!dec || dec.length !== 25 || dec[0] !== 0x00) return { error: "invalid_xrp_address" };
  const inner = dec.slice(0, 21);
  const d1 = await sha256(inner);
  const d2 = await sha256(d1);
  if (d2[0] !== dec[21] || d2[1] !== dec[22] || d2[2] !== dec[23] || d2[3] !== dec[24]) return { error: "invalid_xrp_address" };
  return { address: s };
}

async function rpc(method, params) {
  let last;
  for (const url of RPCS) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 10000);
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": UA },
        body: JSON.stringify({ method, params: [params] }),
        signal: ctl.signal,
      });
      if (!r.ok) throw new Error("http_" + r.status);
      const d = await r.json();
      if (d && d.result && d.result.status !== "error") return d.result;
      last = new Error((d && d.result && d.result.error) || "rpc_error");
    } catch (e) { last = e; } finally { clearTimeout(t); }
  }
  throw last || new Error("xrpl_unavailable");
}

// Ripple epoch (2000-01-01) to ISO.
export function rippleTimeToIso(rippleTime) {
  const n = Number(rippleTime);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date((n + 946684800) * 1000).toISOString();
}

/** Net XRP change for this address, in drops (can be negative). */
export function xrpDeltaDrops(entry, address) {
  const meta = (entry && (entry.meta || entry.metaData)) || {};
  const nodes = meta.AffectedNodes || [];
  let delta = 0;
  let saw = false;
  for (const wrap of nodes) {
    const type = wrap.ModifiedNode ? "ModifiedNode" : wrap.CreatedNode ? "CreatedNode" : wrap.DeletedNode ? "DeletedNode" : null;
    const n = type && wrap[type];
    if (!n || n.LedgerEntryType !== "AccountRoot") continue;
    const fields = n.FinalFields || n.NewFields || {};
    const prev = n.PreviousFields || {};
    const acct = fields.Account || (n.FinalFields && n.FinalFields.Account);
    if (acct !== address) continue;
    saw = true;
    const after = Number(fields.Balance != null ? fields.Balance : 0);
    if (type === "CreatedNode") { delta += after; continue; }
    if (type === "DeletedNode") { delta -= Number((n.FinalFields || {}).Balance || 0); continue; }
    const before = prev.Balance != null ? Number(prev.Balance) : after;
    delta += after - before;
  }
  return saw ? delta : 0;
}

export function summarizeXrpTx(entry, address) {
  const tx = (entry && (entry.tx || entry.tx_json || entry.transaction)) || entry || {};
  const hash = String(tx.hash || entry.hash || "");
  const drops = xrpDeltaDrops(entry, address);
  const confirmed = entry && entry.validated !== false && (tx.ledger_index != null || entry.ledger_index != null);
  const at = rippleTimeToIso(tx.date != null ? tx.date : entry.date);
  return {
    txid: hash,
    direction: drops > 0 ? "in" : (drops < 0 ? "out" : "self"),
    drops: Math.abs(drops),
    xrp: Math.abs(drops) / DROPS,
    confirmed: !!confirmed,
    at,
    explorerUrl: hash ? TX_URL + encodeURIComponent(hash) : "",
  };
}

let priceMemo = { at: 0, v: null };
async function xrpPrice() {
  if (priceMemo.v && Date.now() - priceMemo.at < 30000) return priceMemo.v;
  let p = null;
  try {
    const r = await fetch("https://api.exchange.coinbase.com/products/XRP-USD/ticker", { headers: { Accept: "application/json", "User-Agent": UA } });
    if (r.ok) p = Number((await r.json()).price);
  } catch { /* next */ }
  if (!(p > 0)) {
    try {
      const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=ripple&vs_currencies=usd", { headers: { Accept: "application/json", "User-Agent": UA } });
      if (r.ok) { const d = await r.json(); p = Number(d && d.ripple && d.ripple.usd); }
    } catch { /* none */ }
  }
  if (p > 0) priceMemo = { at: Date.now(), v: p };
  return p > 0 ? p : (priceMemo.v || null);
}

let histMemo = { at: 0, rows: null };
async function priceHistory() {
  if (histMemo.rows && Date.now() - histMemo.at < 6 * 3600 * 1000) return histMemo.rows;
  try {
    const r = await fetch("https://api.exchange.coinbase.com/products/XRP-USD/candles?granularity=86400", { headers: { Accept: "application/json", "User-Agent": UA } });
    if (r.ok) {
      const rows = (await r.json() || []).map((c) => [Number(c[0]), Number(c[4])]).filter((x) => x[0] > 0 && x[1] > 0).sort((a, b) => a[0] - b[0]);
      if (rows.length) histMemo = { at: Date.now(), rows };
    }
  } catch { /* leave USD unknown; never guess */ }
  return histMemo.rows || [];
}
export function priceAt(rows, iso) {
  const t = Date.parse(iso) / 1000;
  if (!Number.isFinite(t) || !rows || !rows.length) return null;
  let lo = 0, hi = rows.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (rows[mid][0] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  if (best < 0 || t - rows[best][0] > 48 * 3600) return null;
  return rows[best][1];
}

function publicEntry(e) {
  const memoVal = (e && e.memo) || "";
  return {
    id: (e && e.id) || "",
    address: (e && e.address) || null,
    heldAt: (e && e.heldAt) || "",
    heldAtLabel: heldAtLabel(e && e.heldAt),
    memo: memoVal,
    hasMemo: !!memoVal,
    shared: !!memoVal,
    enteredAmount: (e && e.enteredAmount) || null,
    updatedAt: (e && e.updatedAt) || null,
    addressUrl: (e && e.address) ? ADDR_URL + encodeURIComponent(e.address) : "",
  };
}

function publicCfg(cfg, focus) {
  const list = (cfg && cfg.addresses) || [];
  const e = focus || list[0] || null;
  const base = e ? publicEntry(e) : { address: null, heldAt: "", heldAtLabel: "Not set", memo: "", hasMemo: false, shared: false, enteredAmount: null };
  return {
    configured: list.length > 0,
    addresses: list.map(publicEntry),
    address: base.address || null,
    heldAt: base.heldAt || "",
    heldAtLabel: base.heldAtLabel || "Not set",
    memo: base.memo || "",
    hasMemo: !!base.memo,
    shared: !!base.memo,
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

async function normalizeEntry(row) {
  const address = (await normalizeXrpAddress(row && row.address)) || null;
  if (!address) return null;
  const m = normalizeXrpMemo(row && row.memo);
  return {
    id: String((row && row.id) || newAddrId()).slice(0, 64),
    address,
    heldAt: cleanHeldAt(row && row.heldAt) || "",
    memo: (!m.error && m.memo) || "",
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
        const e = await normalizeEntry(row);
        if (e) list.push(e);
        if (list.length >= MAX_WALLET_ADDRS) break;
      }
    } else if (c.address) {
      const e = await normalizeEntry(c);
      if (e) { list = [e]; migrated = true; }
    }
    const updatedAt = c.updatedAt || (list[0] && list[0].updatedAt) || null;
    if (migrated) {
      await env.OTP_KV.put(CFG_KEY, JSON.stringify({ addresses: list, updatedAt: updatedAt || new Date().toISOString() }));
    }
    return { addresses: list, updatedAt };
  } catch { return { addresses: [], updatedAt: null }; }
}

async function saveConfig(env, addresses, updatedAt) {
  const at = updatedAt || new Date().toISOString();
  await env.OTP_KV.put(CFG_KEY, JSON.stringify({ addresses, updatedAt: at }));
  return { addresses, updatedAt: at };
}

const memo = new Map();

async function loadLastMap(env) {
  try {
    const raw = JSON.parse((await env.OTP_KV.get(LAST_KEY)) || "null");
    if (!raw) return {};
    if (raw.byAddress && typeof raw.byAddress === "object") return raw.byAddress;
    if (raw.address) return { [raw.address]: raw };
    return {};
  } catch { return {}; }
}

async function putLastMap(env, map) {
  await env.OTP_KV.put(LAST_KEY, JSON.stringify({ byAddress: map }));
}

async function readLedgerView(env, address) {
  const hit = memo.get(address);
  if (hit && Date.now() - hit.at < 20000) return { ...hit.v };
  const errors = [];
  let info = null, txPack = null, price = null;
  await Promise.all([
    rpc("account_info", { account: address, ledger_index: "validated", strict: true }).then((r) => { info = r; }).catch(() => { info = null; }),
    rpc("account_tx", { account: address, ledger_index_min: -1, ledger_index_max: -1, limit: VIEW_TXS, binary: false, forward: false }).then((r) => { txPack = r; }).catch(() => { txPack = null; }),
    xrpPrice().then((p) => { price = p; }).catch(() => { price = null; }),
  ]);
  if (!info) errors.push("balance");
  if (!txPack) errors.push("transactions");
  if (!(price > 0)) errors.push("price");
  const lastMap = await loadLastMap(env);
  const last = lastMap[address] || null;
  const drops = info && info.account_data && Number(info.account_data.Balance);
  const bal = Number.isFinite(drops) ? { drops, xrp: drops / DROPS } : (last && last.balance) || null;
  const rawTxs = txPack && Array.isArray(txPack.transactions) ? txPack.transactions : null;
  const rows = rawTxs ? rawTxs.map((e) => summarizeXrpTx(e, address)).filter((t) => t.txid).slice(0, VIEW_TXS) : ((last && last.txs) || []);
  const px = price > 0 ? price : (last && last.priceUsd) || null;
  const stale = errors.includes("balance") || errors.includes("transactions") || errors.includes("price");
  const v = {
    configured: true, chain: "xrp", symbol: "XRP", address, addressUrl: ADDR_URL + encodeURIComponent(address),
    asOf: new Date().toISOString(),
    balance: bal, priceUsd: px, valueUsd: bal && px ? Math.round(bal.xrp * px * 100) / 100 : null,
    txs: rows, errors, stale: stale && !!last,
  };
  if (!errors.length) {
    lastMap[address] = { address, balance: bal, txs: rows, priceUsd: px };
    await putLastMap(env, lastMap);
    memo.set(address, { at: Date.now(), v });
  }
  return v;
}

function usdOf(qty, price) {
  return qty != null && price > 0 ? Math.round(qty * price * 100) / 100 : null;
}

async function readView(env, cfg) {
  const list = cfg.addresses || [];
  const extras = { ...publicCfg(cfg), chain: "xrp", symbol: "XRP", asOf: new Date().toISOString() };
  if (!list.length) return { ...extras, txs: [], errors: [] };

  const wantCb = list.some(isCoinbaseHeld);
  let pack = { ok: false, error: wantCb ? "coinbase_not_configured" : null, xrp: null };
  if (wantCb) {
    try { pack = await readBtcXrpBalances(env); } catch { pack = { ok: false, error: "coinbase_unreachable", xrp: null }; }
  }
  const cbAmt = pack.ok && pack.xrp && Number.isFinite(pack.xrp.amount) ? pack.xrp.amount : null;
  const coinbase = wantCb ? { ok: !!pack.ok, error: pack.ok ? ((cbAmt != null) ? null : "no_account") : (pack.error || "coinbase_error") } : null;

  let price = null;
  const rows = [];
  const allTxs = [];
  const errors = [];
  let stale = false;
  let total = 0;
  let haveTotal = false;
  let cbCounted = false;

  for (const e of list) {
    const row = { ...publicEntry(e), canSetAmount: false, balance: null, valueUsd: null, balanceSource: null, balanceLabel: null, balanceHeldElsewhere: false, balanceNote: null, txs: [], errors: [] };
    if (isCoinbaseHeld(e)) {
      row.balanceHeldElsewhere = true;
      row.balanceNote = balanceNoteFor(e);
      if (cbAmt != null) {
        row.balanceSource = "coinbase";
        row.balanceLabel = "from Coinbase";
        if (!cbCounted) {
          row.balance = { xrp: cbAmt };
          row.valueUsd = usdOf(cbAmt, price);
          row.showsCoinbaseTotal = true;
          total += cbAmt; haveTotal = true; cbCounted = true;
        } else {
          row.includedInCoinbaseTotal = true;
        }
      } else if (e.enteredAmount != null) {
        row.balance = { xrp: e.enteredAmount };
        row.valueUsd = usdOf(e.enteredAmount, price);
        row.balanceSource = "entered";
        row.balanceLabel = "Entered by you";
        row.canSetAmount = true;
        total += e.enteredAmount; haveTotal = true;
      } else {
        row.canSetAmount = true;
      }
    } else if (!usesLedgerBalance(e)) {
      // Robinhood or any other memo/exchange address: per-address entered amount only. Never Coinbase, never the ledger, never a Robinhood API.
      row.balanceHeldElsewhere = true;
      row.balanceNote = balanceNoteFor(e);
      if (e.enteredAmount != null) {
        row.balance = { xrp: e.enteredAmount };
        row.valueUsd = usdOf(e.enteredAmount, price);
        row.balanceSource = "entered";
        row.balanceLabel = "Entered by you";
        row.canSetAmount = true;
        total += e.enteredAmount; haveTotal = true;
      } else {
        row.canSetAmount = true;
      }
    } else {
      const v = await readLedgerView(env, e.address);
      if (!(price > 0) && v.priceUsd > 0) price = v.priceUsd;
      row.balance = v.balance || null;
      row.valueUsd = v.valueUsd != null ? v.valueUsd : usdOf(v.balance && v.balance.xrp, price);
      row.balanceSource = v.balance && v.balance.xrp != null ? "ledger" : null;
      row.txs = v.txs || [];
      row.errors = v.errors || [];
      if (v.errors && v.errors.length) errors.push(...v.errors);
      if (v.stale) stale = true;
      if (v.balance && v.balance.xrp != null) { total += v.balance.xrp; haveTotal = true; }
      for (const t of row.txs) allTxs.push({ ...t, address: e.address });
    }
    rows.push(row);
  }
  if (haveTotal && !(price > 0)) {
    try { price = await xrpPrice(); } catch { price = null; }
    for (const row of rows) {
      const q = row.balance && row.balance.xrp;
      if (row.valueUsd == null && q != null) row.valueUsd = usdOf(q, price);
    }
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
    memo: first.memo,
    hasMemo: first.hasMemo,
    shared: first.shared,
    addressUrl: first.addressUrl,
    balance: haveTotal ? { xrp: total } : null,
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

async function readLedgerActivity(env, address) {
  const errors = [];
  let all = [];
  try {
    let marker;
    for (let i = 0; i < 8 && all.length < MAX_ACTIVITY_TXS; i++) {
      const params = { account: address, ledger_index_min: -1, ledger_index_max: -1, limit: 50, binary: false, forward: false };
      if (marker) params.marker = marker;
      const pack = await rpc("account_tx", params);
      const batch = (pack && pack.transactions) || [];
      all = all.concat(batch);
      if (!pack || !pack.marker || !batch.length) break;
      marker = pack.marker;
    }
  } catch { errors.push("transactions"); }
  const hist = await priceHistory();
  if (!hist.length) errors.push("price_history");
  const seen = new Set();
  const txs = [];
  for (const raw of all) {
    const s = summarizeXrpTx(raw, address);
    if (!s.txid || seen.has(s.txid)) continue;
    seen.add(s.txid);
    const px = s.at ? priceAt(hist, s.at) : null;
    txs.push({ ...s, address, priceUsd: px, usd: px != null ? Math.round(s.xrp * px * 100) / 100 : null });
  }
  return { txs, errors, truncated: all.length >= MAX_ACTIVITY_TXS };
}

async function readActivity(env, cfg) {
  const list = cfg.addresses || [];
  const extras = { ...publicCfg(cfg), chain: "xrp", symbol: "XRP", asOf: new Date().toISOString() };
  const ledger = list.filter(usesLedgerBalance);
  if (!ledger.length) {
    return {
      ...extras, txs: [], errors: [], stale: false, truncated: false,
      balanceHeldElsewhere: list.some((e) => e.memo || isCoinbaseHeld(e)),
      balanceNote: list[0] ? balanceNoteFor(list[0]) : null,
    };
  }
  const all = [];
  const errors = [];
  let truncated = false;
  for (const e of ledger) {
    const part = await readLedgerActivity(env, e.address);
    all.push(...part.txs);
    errors.push(...(part.errors || []));
    if (part.truncated) truncated = true;
    if (all.length >= MAX_ACTIVITY_TXS) { truncated = true; break; }
  }
  all.sort((a, b) => String(b.at || "") < String(a.at || "") ? -1 : 1);
  return { ...extras, address: ledger[0].address, txs: all.slice(0, MAX_ACTIVITY_TXS), errors: [...new Set(errors)], truncated };
}

export function resetXrpMemo() { memo.clear(); priceMemo = { at: 0, v: null }; histMemo = { at: 0, rows: null }; }

export function createXrpRoutes({ json, rateLimit }) {
  async function handle(request, url, env, cors, auth) {
    const path = url.pathname.replace(/\/$/, "");
    const a = await auth.user(request);
    if (a.response) return a.response;
    const corsNs = { ...cors, "Cache-Control": "private, no-store, no-cache" };

    if (path === "/wallet/xrp" && request.method === "GET") {
      const cfg = await loadConfig(env);
      if (!(cfg.addresses && cfg.addresses.length)) return json({ ...publicCfg(cfg), txs: [], errors: [] }, 200, corsNs);
      if (url.searchParams.get("config") === "1") return json({ ...publicCfg(cfg), updatedAt: cfg.updatedAt }, 200, corsNs);
      return json(await readView(env, cfg), 200, corsNs);
    }

    if (path === "/wallet/xrp/activity" && request.method === "GET") {
      const cfg = await loadConfig(env);
      if (!(cfg.addresses && cfg.addresses.length)) return json({ ...publicCfg(cfg), txs: [], errors: [] }, 200, corsNs);
      return json(await readActivity(env, cfg), 200, corsNs);
    }

    if (path === "/wallet/xrp/address" && request.method === "POST") {
      if (!(await rateLimit(env, "xrp-address:" + a.payload.sub, 20, 3600))) return json({ error: "rate_limited" }, 429, cors);
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const cur = await loadConfig(env);
      const list = (cur.addresses || []).slice();
      const addrIn = body && body.address !== undefined;
      const heldIn = body && body.heldAt !== undefined;
      const memoIn = body && body.memo !== undefined;
      const idIn = !!(body && body.id);
      const removing = !!(body && (body.remove === true || (addrIn && (body.address === null || body.address === ""))));
      if (!addrIn && !heldIn && !memoIn && !removing && !idIn) return json({ error: "nothing_to_change" }, 400, cors);

      if (removing) {
        let idx = idIn ? list.findIndex((e) => e.id === body.id) : (list.length === 1 ? 0 : -1);
        if (idx < 0) return json({ error: "invalid_xrp_address" }, 400, cors);
        if (!auth.fresh) return json({ error: "totp_not_configured" }, 503, cors);
        const f = await auth.fresh(request, a.payload, body);
        if (f.response) return f.response;
        const removed = list[idx];
        list.splice(idx, 1);
        const next = await saveConfig(env, list);
        memo.clear();
        try { await env.OTP_KV.delete(LAST_KEY); } catch { /* ignore */ }
        return json({ ok: true, ...publicCfg(next), removedId: removed.id, updatedAt: next.updatedAt, ...(f.sess || {}) }, 200, corsNs);
      }

      let address = null, memoVal = "";
      if (addrIn) {
        const raw = body.address;
        if (typeof raw !== "string" && typeof raw !== "number") return json({ error: "invalid_xrp_address" }, 400, cors);
        const parsed = await parseXrpDestination(raw, memoIn ? body.memo : "");
        if (parsed.error) return json({ error: parsed.error, hint: memoHint(parsed.error) }, 400, cors);
        address = parsed.address;
        memoVal = parsed.memo;
      } else if (memoIn) {
        const m = normalizeXrpMemo(body.memo);
        if (m.error) return json({ error: m.error, hint: memoHint(m.error) }, 400, cors);
        memoVal = m.memo;
      }

      let idx = -1;
      if (idIn) idx = list.findIndex((e) => e.id === body.id);
      else if (address) idx = list.findIndex((e) => e.address === address);
      else if (list.length === 1 && (heldIn || memoIn)) idx = 0;

      if (idx < 0) {
        if (!address) return json({ error: "invalid_xrp_address" }, 400, cors);
        if (list.some((e) => e.address === address)) return json({ error: "duplicate_address", hint: "That XRP address is already in your list. Edit it instead." }, 400, cors);
        if (list.length >= MAX_WALLET_ADDRS) return json({ error: "too_many_addresses", hint: "You can save up to " + MAX_WALLET_ADDRS + " XRP addresses." }, 400, cors);
        if (!auth.fresh) return json({ error: "totp_not_configured" }, 503, cors);
        const f = await auth.fresh(request, a.payload, body);
        if (f.response) return f.response;
        const heldAt = heldIn ? (cleanHeldAt(body.heldAt) || "") : "";
        const entry = { id: newAddrId(), address, heldAt, memo: memoVal, enteredAmount: null, updatedAt: new Date().toISOString() };
        list.push(entry);
        const next = await saveConfig(env, list, entry.updatedAt);
        memo.clear();
        if (memoVal) { try { await env.OTP_KV.delete(LAST_KEY); } catch { /* ignore */ } }
        return json({ ok: true, ...publicCfg(next, entry), updatedAt: next.updatedAt, ...(f.sess || {}) }, 200, corsNs);
      }

      const e = list[idx];
      const nextAddr = address || e.address;
      const nextMemo = addrIn || memoIn ? (address ? memoVal : (memoIn ? memoVal : e.memo)) : e.memo;
      const nextHeld = heldIn ? ((cleanHeldAt(body.heldAt) || "") || (!idIn ? (e.heldAt || "") : "")) : (e.heldAt || "");
      if (nextAddr === e.address && nextHeld === (e.heldAt || "") && nextMemo === (e.memo || "")) return json({ error: "nothing_to_change" }, 400, cors);
      if (nextAddr !== e.address && list.some((x, i) => i !== idx && x.address === nextAddr)) return json({ error: "duplicate_address", hint: "That XRP address is already in your list. Edit it instead." }, 400, cors);
      if (!auth.fresh) return json({ error: "totp_not_configured" }, 503, cors);
      const f = await auth.fresh(request, a.payload, body);
      if (f.response) return f.response;
      const entry = {
        id: e.id, address: nextAddr, heldAt: nextHeld, memo: nextMemo,
        enteredAmount: nextAddr === e.address ? (e.enteredAmount || null) : null,
        updatedAt: new Date().toISOString(),
      };
      list[idx] = entry;
      const next = await saveConfig(env, list, entry.updatedAt);
      memo.clear();
      if (nextMemo) { try { await env.OTP_KV.delete(LAST_KEY); } catch { /* ignore */ } }
      return json({ ok: true, ...publicCfg(next, entry), updatedAt: next.updatedAt, ...(f.sess || {}) }, 200, corsNs);
    }

    if (path === "/wallet/xrp/amount" && request.method === "POST") {
      if (!(await rateLimit(env, "xrp-amount:" + a.payload.sub, 20, 3600))) return json({ error: "rate_limited" }, 429, cors);
      const cur = await loadConfig(env);
      const list = (cur.addresses || []).slice();
      if (!list.length) return json({ error: "invalid_xrp_address" }, 400, cors);
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const idx = body.id ? list.findIndex((e) => e.id === body.id) : (list.length === 1 ? 0 : -1);
      if (idx < 0) return json({ error: "invalid_xrp_address", hint: "Choose which address this amount is for." }, 400, cors);
      const parsed = normalizeManualAmount(body && body.amount);
      if (parsed.error) return json({ error: parsed.error, hint: "Enter a positive XRP amount, up to 8 decimal places." }, 400, cors);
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
