// XRP wallet card (VIEW ONLY). The owner saves a destination-tag-free classic r-address
// (it may be a Coinbase deposit address; this is not assumed to be a key he generated here).
// Balance and transactions come from public XRPL servers. There is NO key, NO signing and NO send path.
// Changing the address or the "Held at" label needs a fresh 2FA check (auth.fresh), like the Bitcoin address.
// This module is never connected to any XRP account until the owner pastes an address. No default address.

import { readBtcXrpBalances, normalizeManualAmount, usesCoinbaseBalance } from "./coinbase.js";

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

function publicCfg(cfg) {
  const memoVal = (cfg && cfg.memo) || "";
  return {
    configured: !!(cfg && cfg.address),
    address: (cfg && cfg.address) || null,
    heldAt: (cfg && cfg.heldAt) || "",
    heldAtLabel: heldAtLabel(cfg && cfg.heldAt),
    memo: memoVal,
    hasMemo: !!memoVal,
    shared: !!memoVal,
  };
}

function balanceNoteFor(cfg) {
  const place = (cfg && cfg.heldAt && String(cfg.heldAt).trim()) || "Coinbase";
  return "Balance held at " + place + "; view it there";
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

async function loadConfig(env) {
  try {
    const c = JSON.parse((await env.OTP_KV.get(CFG_KEY)) || "null") || {};
    const address = (await normalizeXrpAddress(c.address)) || null;
    const heldAt = address ? (cleanHeldAt(c.heldAt) || "") : "";
    const m = normalizeXrpMemo(c.memo);
    const memoVal = address && !m.error ? m.memo : "";
    const entered = address ? (normalizeManualAmount(c.enteredAmount).amount || null) : null;
    return { address, heldAt, memo: memoVal, enteredAmount: entered, updatedAt: c.updatedAt || null };
  } catch { return { address: null, heldAt: "", memo: "", enteredAmount: null, updatedAt: null }; }
}

const memo = new Map();

async function applyXrpExternalBalance(env, cfg, base) {
  const want = usesCoinbaseBalance(cfg);
  const entered = cfg.enteredAmount || null;
  const out = {
    ...base,
    enteredAmount: entered,
    canSetAmount: false,
    balanceSource: base.balanceSource || null,
    balanceLabel: base.balanceLabel || null,
    coinbase: null,
  };
  async function withPrice(qty) {
    let price = out.priceUsd;
    if (!(price > 0)) {
      try { price = await xrpPrice(); } catch { price = null; }
    }
    out.priceUsd = price > 0 ? price : (out.priceUsd || null);
    if (qty != null && out.priceUsd > 0) out.valueUsd = Math.round(qty * out.priceUsd * 100) / 100;
  }
  if (!want) {
    if (out.balance && out.balance.xrp != null && out.valueUsd == null) await withPrice(out.balance.xrp);
    return out;
  }
  let pack = { ok: false, error: "coinbase_not_configured", xrp: null };
  try { pack = await readBtcXrpBalances(env); } catch { pack = { ok: false, error: "coinbase_unreachable", xrp: null }; }
  out.coinbase = { ok: !!pack.ok, error: pack.ok ? ((pack.xrp && Number.isFinite(pack.xrp.amount)) ? null : "no_account") : (pack.error || "coinbase_error") };
  const cbAmt = pack.ok && pack.xrp && Number.isFinite(pack.xrp.amount) ? pack.xrp.amount : null;
  if (cbAmt != null) {
    out.balance = { xrp: cbAmt };
    out.balanceSource = "coinbase";
    out.balanceLabel = "from Coinbase";
    out.canSetAmount = false;
    await withPrice(cbAmt);
    return out;
  }
  // Memo/shared addresses never fall back to the XRPL ledger. Unique addresses can.
  if (!cfg.memo && out.balance && out.balance.xrp != null) {
    out.balanceSource = out.balanceSource || "ledger";
    return out;
  }
  if (entered != null) {
    out.balance = { xrp: entered };
    out.balanceSource = "entered";
    out.balanceLabel = "Entered by you";
    out.canSetAmount = true;
    await withPrice(entered);
    return out;
  }
  if (cfg.memo) {
    out.balance = null;
    out.valueUsd = null;
  }
  out.canSetAmount = true;
  return out;
}

async function readView(env, cfg) {
  const address = cfg.address;
  const extras = { ...publicCfg(cfg) };
  if (cfg.memo) {
    const base = {
      ...extras, chain: "xrp", symbol: "XRP",
      addressUrl: ADDR_URL + encodeURIComponent(address),
      asOf: new Date().toISOString(),
      balance: null, priceUsd: null, valueUsd: null, txs: [], errors: [], stale: false,
      balanceHeldElsewhere: true, balanceNote: balanceNoteFor(cfg),
    };
    return applyXrpExternalBalance(env, cfg, base);
  }
  const hit = memo.get(address);
  if (hit && Date.now() - hit.at < 20000) return applyXrpExternalBalance(env, cfg, { ...hit.v, ...extras });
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
  let last = null;
  try { last = JSON.parse((await env.OTP_KV.get(LAST_KEY)) || "null"); } catch { last = null; }
  if (last && last.address !== address) last = null;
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
    const snap = { address, balance: bal, txs: rows, priceUsd: px };
    if (!last || JSON.stringify({ address: last.address, balance: last.balance, txs: last.txs, priceUsd: last.priceUsd }) !== JSON.stringify(snap)) await env.OTP_KV.put(LAST_KEY, JSON.stringify(snap));
    memo.set(address, { at: Date.now(), v });
  }
  return applyXrpExternalBalance(env, cfg, { ...v, ...extras });
}

async function readActivity(env, cfg) {
  if (cfg.memo) {
    return {
      ...publicCfg(cfg), chain: "xrp", symbol: "XRP",
      addressUrl: ADDR_URL + encodeURIComponent(cfg.address),
      asOf: new Date().toISOString(), txs: [], errors: [], stale: false, truncated: false,
      balanceHeldElsewhere: true, balanceNote: balanceNoteFor(cfg),
    };
  }
  const address = cfg.address;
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
    txs.push({ ...s, priceUsd: px, usd: px != null ? Math.round(s.xrp * px * 100) / 100 : null });
  }
  return { ...publicCfg(cfg), chain: "xrp", symbol: "XRP", address, asOf: new Date().toISOString(), txs, errors, truncated: all.length >= MAX_ACTIVITY_TXS };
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
      if (!cfg.address) return json({ ...publicCfg(cfg), txs: [], errors: [] }, 200, corsNs);
      if (url.searchParams.get("config") === "1") return json({ ...publicCfg(cfg), updatedAt: cfg.updatedAt }, 200, corsNs);
      return json(await readView(env, cfg), 200, corsNs);
    }

    if (path === "/wallet/xrp/activity" && request.method === "GET") {
      const cfg = await loadConfig(env);
      if (!cfg.address) return json({ ...publicCfg(cfg), txs: [], errors: [] }, 200, corsNs);
      return json(await readActivity(env, cfg), 200, corsNs);
    }

    if (path === "/wallet/xrp/address" && request.method === "POST") {
      if (!(await rateLimit(env, "xrp-address:" + a.payload.sub, 20, 3600))) return json({ error: "rate_limited" }, 429, cors);
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const cur = await loadConfig(env);
      const addrIn = body && body.address !== undefined;
      const heldIn = body && body.heldAt !== undefined;
      const memoIn = body && body.memo !== undefined;
      if (!addrIn && !heldIn && !memoIn) return json({ error: "nothing_to_change" }, 400, cors);
      let address = cur.address;
      let memoVal = cur.memo || "";
      if (addrIn) {
        const raw = body.address;
        if (raw === null || raw === "") { address = null; memoVal = ""; }
        else {
          if (typeof raw !== "string" && typeof raw !== "number") return json({ error: "invalid_xrp_address" }, 400, cors);
          const parsed = await parseXrpDestination(raw, memoIn ? body.memo : "");
          if (parsed.error) return json({ error: parsed.error, hint: memoHint(parsed.error) }, 400, cors);
          address = parsed.address;
          memoVal = parsed.memo;
        }
      } else if (memoIn) {
        const m = normalizeXrpMemo(body.memo);
        if (m.error) return json({ error: m.error, hint: memoHint(m.error) }, 400, cors);
        if (!address && m.memo) return json({ error: "invalid_xrp_address" }, 400, cors);
        memoVal = address ? m.memo : "";
      }
      let heldAt = cur.heldAt || "";
      if (heldIn) heldAt = cleanHeldAt(body.heldAt) || "";
      if (!address) { heldAt = addrIn ? "" : heldAt; memoVal = ""; }
      if (address === cur.address && heldAt === (cur.heldAt || "") && memoVal === (cur.memo || "")) return json({ error: "nothing_to_change" }, 400, cors);
      if (!address && !cur.address) return json({ error: "nothing_to_change" }, 400, cors);
      if (!auth.fresh) return json({ error: "totp_not_configured" }, 503, cors);
      const f = await auth.fresh(request, a.payload, body);
      if (f.response) return f.response;
      const next = { address, heldAt, memo: address ? memoVal : "", enteredAmount: address ? (cur.enteredAmount || null) : null, updatedAt: new Date().toISOString() };
      await env.OTP_KV.put(CFG_KEY, JSON.stringify(next));
      memo.clear();
      try { if (!address || memoVal) await env.OTP_KV.delete(LAST_KEY); } catch { /* ignore */ }
      return json({ ok: true, ...publicCfg(next), updatedAt: next.updatedAt, ...(f.sess || {}) }, 200, corsNs);
    }

    if (path === "/wallet/xrp/amount" && request.method === "POST") {
      if (!(await rateLimit(env, "xrp-amount:" + a.payload.sub, 20, 3600))) return json({ error: "rate_limited" }, 429, cors);
      const cur = await loadConfig(env);
      if (!cur.address) return json({ error: "invalid_xrp_address" }, 400, cors);
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const parsed = normalizeManualAmount(body && body.amount);
      if (parsed.error) return json({ error: parsed.error, hint: "Enter a positive XRP amount, up to 8 decimal places." }, 400, cors);
      if (parsed.amount === (cur.enteredAmount || null)) return json({ error: "nothing_to_change" }, 400, cors);
      if (!auth.fresh) return json({ error: "totp_not_configured" }, 503, cors);
      const f = await auth.fresh(request, a.payload, body);
      if (f.response) return f.response;
      const next = { address: cur.address, heldAt: cur.heldAt || "", memo: cur.memo || "", enteredAmount: parsed.amount, updatedAt: new Date().toISOString() };
      await env.OTP_KV.put(CFG_KEY, JSON.stringify(next));
      memo.clear();
      return json({ ok: true, ...publicCfg(next), enteredAmount: next.enteredAmount, updatedAt: next.updatedAt, ...(f.sess || {}) }, 200, corsNs);
    }

    return json({ error: "not_found" }, 404, cors);
  }
  return { handle };
}
