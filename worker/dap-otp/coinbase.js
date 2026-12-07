// Coinbase Onramp for the dashboard (Deposit + Buy & Sell buttons). Server side only.
//
//   GET  /coinbase/status           owner + 2FA. {configured, options:[...], sell:{supported:false, reason}}
//   GET  /coinbase/key-permissions  owner + signed-in. Signs a CDP JWT and calls Coinbase
//                                   GET /api/v3/brokerage/key_permissions. Returns ONLY
//                                   {can_view, can_trade, can_transfer} and any error code.
//                                   If can_view is true, also paginates GET /v2/accounts (cap 10 pages)
//                                   for BTC and XRP only, falling back to GET /api/v3/brokerage/accounts
//                                   if neither appears, then GET /v2/accounts/:id/addresses. JWT uris
//                                   claims omit the query string. Returns those public deposit addresses
//                                   + network (+ XRP destination tag) and safe page diagnostics.
//                                   Never calls trade or transfer endpoints. Does not save addresses.
//   POST /coinbase/session   owner + 2FA, browser origin must be digitalassetpro.io.
//                            {mode:"deposit"|"buy", option:"ETH-base", amountUsd?} -> {ok, url, expiresInSec, destination}
//                            Builds a CDP session token on the server and returns the Coinbase-hosted Onramp URL.
//                            503 {error:"coinbase_not_configured"} until the secrets below exist.
//
// Secrets (added by Bradley in the Cloudflare dashboard, never in the repo or chat):
//   CDP_API_KEY_ID      the Secret API key ID (a UUID, or organizations/.../apiKeys/...)
//   CDP_API_KEY_SECRET  its secret: base64 (Ed25519, recommended) or the PEM text of an ECDSA key
//
// Docs followed (docs.cdp.coinbase.com, checked 2026-12-06):
//   - POST https://api.developer.coinbase.com/onramp/v1/token {addresses:[{address, blockchains}], assets, clientIp}
//     -> {token}. Single use, expires in 5 minutes, so one token per click.
//   - Auth: Bearer JWT. EdDSA (Ed25519) or ES256. Header {alg, kid, typ:"JWT", nonce}; claims
//     {sub: keyId, iss: "cdp", uris: ["POST api.developer.coinbase.com/onramp/v1/token"], nbf, exp (120 s)}.
//   - URL: https://pay.coinbase.com/buy/select-asset?sessionToken=...&defaultNetwork&defaultAsset&presetFiatAmount
//          &defaultExperience=buy|send&fiatCurrency&partnerUserRef&redirectUrl
//   - Security requirements: CORS locked to digitalassetpro.io (worker.js corsHeaders), authenticated owner-only
//     endpoint, real client IP from Cloudflare (never from a spoofable header).
//   - Offramp (sell) needs the app to send crypto from the wallet to a Coinbase-issued address afterwards. The
//     dashboard Send execution isn't built and any new address has the 48h Allow-list hold, so Sell stays disabled.

const CDP_HOST = "api.developer.coinbase.com";
const TOKEN_PATH = "/onramp/v1/token";
const PAY_URL = "https://pay.coinbase.com/buy/select-asset";
const REDIRECT_URL = "https://digitalassetpro.io/dashboard.html";

// What the picker offers. `family` picks which configured wallet address is used; the client never sends an address.
// Add rows here to offer more (the network string is Coinbase's name for it).
export const COINBASE_OPTIONS = [
  { id: "ETH-ethereum", asset: "ETH", network: "ethereum", family: "evm", label: "ETH on Ethereum" },
  { id: "ETH-base", asset: "ETH", network: "base", family: "evm", label: "ETH on Base" },
  { id: "USDC-base", asset: "USDC", network: "base", family: "evm", label: "USDC on Base", note: "New York residents: Coinbase only sells USDC on Ethereum." },
  { id: "USDC-ethereum", asset: "USDC", network: "ethereum", family: "evm", label: "USDC on Ethereum" },
  { id: "SOL-solana", asset: "SOL", network: "solana", family: "solana", label: "SOL on Solana" },
  { id: "USDC-solana", asset: "USDC", network: "solana", family: "solana", label: "USDC on Solana", note: "New York residents: Coinbase only sells USDC on Ethereum." },
];
export const SELL_NOTE = "Sell isn't available yet. Coinbase's cash-out needs this dashboard to send your crypto to a Coinbase address, and sending from the dashboard isn't switched on. For now, send the coins to your Coinbase account yourself and sell there.";

const enc = new TextEncoder();
const b64url = (bytes) => {
  let s = ""; const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64decode = (s) => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function cdpConfigured(env) {
  return !!(env && String(env.CDP_API_KEY_ID || "").trim() && String(env.CDP_API_KEY_SECRET || "").trim());
}

// ---- DER helpers: Coinbase's ECDSA keys are SEC1 ("BEGIN EC PRIVATE KEY"); WebCrypto wants PKCS#8. ----
function derLen(n) {
  if (n < 128) return Uint8Array.of(n);
  const out = []; while (n > 0) { out.unshift(n & 255); n >>= 8; }
  return Uint8Array.of(128 | out.length, ...out);
}
function derCat(tag, ...parts) {
  const body = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0; for (const p of parts) { body.set(p, o); o += p.length; }
  return Uint8Array.of(tag, ...derLen(body.length), ...body);
}
const P256_ALG = Uint8Array.of(0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07);
export function sec1ToPkcs8(sec1) { return derCat(0x30, Uint8Array.of(2, 1, 0), P256_ALG, derCat(0x04, sec1)); }

// Returns {alg, sign(bytes) -> Uint8Array signature} or throws Error("invalid_key_format").
export async function loadSigningKey(secretRaw) {
  const secret = String(secretRaw || "").trim().replace(/\\n/g, "\n");
  const pem = /-----BEGIN ([A-Z ]*)PRIVATE KEY-----([\s\S]*?)-----END [A-Z ]*PRIVATE KEY-----/.exec(secret);
  try {
    if (pem) {
      const der = b64decode(pem[2]);
      const pkcs8 = pem[1].trim() === "EC" ? sec1ToPkcs8(der) : der;
      const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
      // WebCrypto returns raw r||s, which is exactly the JWS ES256 form.
      return { alg: "ES256", sign: async (data) => new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, data)) };
    }
    const raw = b64decode(secret);
    if (raw.length === 64) { // Ed25519: 32-byte seed + 32-byte public key
      const jwk = { kty: "OKP", crv: "Ed25519", d: b64url(raw.slice(0, 32)), x: b64url(raw.slice(32)) };
      const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
      return { alg: "EdDSA", sign: async (data) => new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, data)) };
    }
  } catch { /* fall through */ }
  throw new Error("invalid_key_format");
}

export async function buildCdpJwt(keyId, secret, method, host, path, nowSec = Math.floor(Date.now() / 1000)) {
  const k = await loadSigningKey(secret);
  // CDP requires the uris claim to be "{METHOD} {host}{path}" with no query string, even when the request has one.
  const pathOnly = String(path || "").split("?")[0];
  const header = { alg: k.alg, kid: keyId, typ: "JWT", nonce: hex(crypto.getRandomValues(new Uint8Array(16))) };
  const claims = { sub: keyId, iss: "cdp", uris: [`${method} ${host}${pathOnly}`], iat: nowSec, nbf: nowSec, exp: nowSec + 120 };
  const input = b64url(enc.encode(JSON.stringify(header))) + "." + b64url(enc.encode(JSON.stringify(claims)));
  return input + "." + b64url(await k.sign(enc.encode(input)));
}


const ADV_HOST = "api.coinbase.com";
const KEY_PERM_PATH = "/api/v3/brokerage/key_permissions";
const V2_ACCOUNTS = "/v2/accounts";
const V3_ACCOUNTS = "/api/v3/brokerage/accounts";
const V2_VERSION = "2022-01-07";
const MAX_ACCOUNT_PAGES = 10;

function boolOrNull(v) {
  return v === true ? true : v === false ? false : null;
}

/** BTC and XRP account balances only. Other currencies are ignored. Sums if more than one account exists. */
export function btcXrpAccountBalances(accounts) {
  const out = { btc: null, xrp: null };
  for (const acct of accounts || []) {
    const currency = String((acct && (acct.currency || (acct.balance && acct.balance.currency))) || "").toUpperCase();
    if (currency !== "BTC" && currency !== "XRP") continue;
    const n = Number(acct && acct.balance && acct.balance.amount);
    if (!Number.isFinite(n)) continue;
    const key = currency === "BTC" ? "btc" : "xrp";
    const prev = out[key] && out[key].amount != null ? out[key].amount : 0;
    out[key] = { currency, amount: prev + n };
  }
  return out;
}

export function normalizeManualAmount(raw) {
  if (raw == null || String(raw).trim() === "") return { amount: null };
  const s = String(raw).trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,8})?$/.test(s)) return { error: "invalid_amount" };
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0 || n > 1e12) return { error: "invalid_amount" };
  return { amount: n };
}

let balCache = { at: 0, v: null };
export function resetCoinbaseBalMemo() { balCache = { at: 0, v: null }; }

function coinbaseErrCode(data, status) {
  return String((data && (data.error || data.code || data.error_details || data.message)) || status || "").slice(0, 80);
}

function accountCurrency(acct) {
  return String((acct && (acct.currency || (acct.balance && acct.balance.currency) || (acct.available_balance && acct.available_balance.currency))) || "").toUpperCase();
}

function foundBtcXrp(accounts) {
  let xrpFound = false, btcFound = false;
  for (const acct of accounts || []) {
    const c = accountCurrency(acct);
    if (c === "XRP") xrpFound = true;
    if (c === "BTC") btcFound = true;
  }
  return { xrpFound, btcFound };
}

/** Owner-only diagnostics. No secrets, no other coin balances. */
export function publicCoinbaseDiag(pack) {
  if (!pack) return { pagesRead: 0, accountsSeen: 0, xrpFound: false, btcFound: false, lastStatus: null, lastCode: null };
  return {
    pagesRead: Number(pack.pagesRead) || 0,
    accountsSeen: Number(pack.accountsSeen) || 0,
    xrpFound: !!pack.xrpFound,
    btcFound: !!pack.btcFound,
    lastStatus: pack.lastStatus == null || pack.lastStatus === "" ? null : (Number(pack.lastStatus) || pack.lastStatus),
    lastCode: pack.lastCode ? String(pack.lastCode).slice(0, 80) : null,
    source: pack.source === "v3" || pack.source === "v2" ? pack.source : null,
  };
}

/** Short card line when a Coinbase read fails or the asset isn't in the wallets we could read. */
export function coinbaseCardReason(pack, kind) {
  if (!pack) return null;
  const asset = kind === "btc" ? "BTC" : "XRP";
  const code = String(pack.lastCode || pack.code || "").toLowerCase();
  const status = Number(pack.lastStatus);
  if (pack.ok) {
    const amt = pack[kind] && Number.isFinite(pack[kind].amount) ? pack[kind].amount : null;
    if (amt != null) return null;
    const found = kind === "btc" ? pack.btcFound : pack.xrpFound;
    return found ? null : ("Coinbase: no " + asset + " wallet found");
  }
  if (status === 401 || code.includes("unauthorized")) return "Coinbase: unauthorized";
  if (status === 403 || code.includes("forbidden")) return "Coinbase: forbidden";
  if (pack.error === "coinbase_not_configured") return "Coinbase: not configured";
  if (pack.error === "coinbase_key_invalid") return "Coinbase: key invalid";
  if (pack.error === "coinbase_unreachable") return "Coinbase: unreachable";
  if (pack.error === "rate_limited") return "Coinbase: rate limited";
  const raw = String(pack.lastCode || pack.code || "").slice(0, 80);
  if (raw && raw !== "coinbase_error" && !/^\d+$/.test(raw)) return "Coinbase: " + raw;
  if (status) return "Coinbase: HTTP " + status;
  return "Coinbase: error";
}

export function publicCoinbaseView(pack, kind) {
  if (!pack) return null;
  const amt = pack.ok && pack[kind] && Number.isFinite(pack[kind].amount) ? pack[kind].amount : null;
  return {
    ok: !!pack.ok,
    error: pack.ok ? ((amt != null) ? null : "no_account") : (pack.error || "coinbase_error"),
    reason: coinbaseCardReason(pack, kind),
    ...publicCoinbaseDiag(pack),
  };
}

/** Only follow Coinbase's own /v2/accounts list pagination, never an arbitrary URL. */
export function safeV2AccountsPath(next) {
  if (!next || typeof next !== "string") return null;
  let p = next.trim();
  if (/^https:\/\/api\.coinbase\.com\//i.test(p)) {
    try {
      const u = new URL(p);
      if (u.hostname !== "api.coinbase.com") return null;
      p = u.pathname + u.search;
    } catch { return null; }
  }
  if (!p.startsWith("/v2/accounts")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(p) || p.includes("\\") || /[\s]/.test(p)) return null;
  const pathOnly = p.split("?")[0];
  if (pathOnly !== "/v2/accounts") return null;
  return p;
}

function shapeBrokerageAccounts(accounts) {
  return (accounts || []).map((a) => ({
    id: (a && (a.uuid || a.id)) || null,
    currency: a && a.currency,
    balance: {
      amount: a && a.available_balance && a.available_balance.value,
      currency: (a && a.available_balance && a.available_balance.currency) || (a && a.currency) || "",
    },
  }));
}

async function pageV2Accounts(env) {
  const accounts = [];
  let pagesRead = 0, lastStatus = null, lastCode = null, ok = true;
  let path = V2_ACCOUNTS + "?limit=100";
  const seenPaths = new Set();
  for (let i = 0; i < MAX_ACCOUNT_PAGES; i++) {
    if (seenPaths.has(path)) break;
    seenPaths.add(path);
    const acc = await cdpFetch(env, "GET", ADV_HOST, path, { headers: { "CB-VERSION": V2_VERSION } });
    pagesRead++;
    lastStatus = acc.res.status;
    if (!acc.res.ok) {
      lastCode = coinbaseErrCode(acc.data, acc.res.status);
      ok = false;
      break;
    }
    const page = (acc.data && acc.data.data) || [];
    if (Array.isArray(page)) accounts.push(...page);
    const next = safeV2AccountsPath(acc.data && acc.data.pagination && acc.data.pagination.next_uri);
    if (next) { path = next; continue; }
    if (page.length >= 100 && page[page.length - 1] && page[page.length - 1].id) {
      path = V2_ACCOUNTS + "?limit=100&starting_after=" + encodeURIComponent(String(page[page.length - 1].id));
      continue;
    }
    break;
  }
  const flags = foundBtcXrp(accounts);
  return { ok, accounts, pagesRead, accountsSeen: accounts.length, lastStatus, lastCode, source: "v2", ...flags };
}

async function pageV3Accounts(env) {
  const raw = [];
  let pagesRead = 0, lastStatus = null, lastCode = null, ok = true;
  let cursor = "";
  for (let i = 0; i < MAX_ACCOUNT_PAGES; i++) {
    let path = V3_ACCOUNTS + "?limit=250";
    if (cursor) path += "&cursor=" + encodeURIComponent(cursor);
    const acc = await cdpFetch(env, "GET", ADV_HOST, path);
    pagesRead++;
    lastStatus = acc.res.status;
    if (!acc.res.ok) {
      lastCode = coinbaseErrCode(acc.data, acc.res.status);
      ok = false;
      break;
    }
    const page = (acc.data && acc.data.accounts) || [];
    if (Array.isArray(page)) raw.push(...page);
    const hasNext = !!(acc.data && acc.data.has_next);
    const nextCursor = acc.data && acc.data.cursor != null ? String(acc.data.cursor) : "";
    if (!hasNext || !nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  const accounts = shapeBrokerageAccounts(raw);
  const flags = foundBtcXrp(accounts);
  return { ok, accounts, pagesRead, accountsSeen: accounts.length, lastStatus, lastCode, source: "v3", ...flags };
}

/** Paginate Coinbase App GET /v2/accounts; fall back to Advanced Trade GET /api/v3/brokerage/accounts if no BTC/XRP. Read-only. */
export async function listBtcXrpAccounts(env) {
  const v2 = await pageV2Accounts(env);
  const needFallback = !v2.ok || (!v2.xrpFound && !v2.btcFound);
  if (!needFallback) return v2;
  const v3 = await pageV3Accounts(env);
  const merged = {
    pagesRead: (v2.pagesRead || 0) + (v3.pagesRead || 0),
    accountsSeen: (v2.accountsSeen || 0) + (v3.accountsSeen || 0),
    xrpFound: !!(v2.xrpFound || v3.xrpFound),
    btcFound: !!(v2.btcFound || v3.btcFound),
    lastStatus: v3.lastStatus != null ? v3.lastStatus : v2.lastStatus,
    lastCode: v3.lastCode || v2.lastCode,
    source: (v3.ok && (v3.xrpFound || v3.btcFound)) ? "v3" : "v2",
  };
  if (v3.ok && (v3.xrpFound || v3.btcFound)) return { ok: true, accounts: v3.accounts, ...merged };
  if (v2.ok) return { ok: true, accounts: v2.accounts, ...merged };
  return { ok: false, accounts: [], ...merged, error: "coinbase_error", code: merged.lastCode };
}

/** Read-only paginated account balances for BTC and XRP only. Never calls trade or transfer endpoints. */
export async function readBtcXrpBalances(env) {
  if (!cdpConfigured(env)) return { ok: false, error: "coinbase_not_configured", btc: null, xrp: null, pagesRead: 0, accountsSeen: 0, xrpFound: false, btcFound: false, lastStatus: null, lastCode: null };
  if (balCache.v && Date.now() - balCache.at < 20000) return balCache.v;
  try {
    const listed = await listBtcXrpAccounts(env);
    const diag = publicCoinbaseDiag(listed);
    if (!listed.ok) {
      return { ok: false, error: "coinbase_error", code: listed.lastCode || listed.code || "coinbase_error", btc: null, xrp: null, ...diag };
    }
    const bal = btcXrpAccountBalances(listed.accounts);
    const v = { ok: true, error: null, btc: bal.btc, xrp: bal.xrp, ...diag };
    balCache = { at: Date.now(), v };
    return v;
  } catch (e) {
    if (e && e.message === "invalid_key_format") return { ok: false, error: "coinbase_key_invalid", btc: null, xrp: null, pagesRead: 0, accountsSeen: 0, xrpFound: false, btcFound: false, lastStatus: null, lastCode: null };
    return { ok: false, error: "coinbase_unreachable", btc: null, xrp: null, pagesRead: 0, accountsSeen: 0, xrpFound: false, btcFound: false, lastStatus: null, lastCode: null };
  }
}

export const MAX_WALLET_ADDRS = 10;

export function isCoinbaseHeld(cfg) {
  return !!(cfg && /coinbase/i.test((cfg.heldAt || "")));
}
export function isRobinhoodHeld(cfg) {
  return !!(cfg && /robinhood/i.test((cfg.heldAt || "")));
}
/** Unique self-held addresses can be read from the public ledger. Memo, Coinbase, and Robinhood entries cannot. */
export function usesLedgerBalance(cfg) {
  if (!cfg || !cfg.address) return false;
  if (cfg.memo) return false;
  if (isCoinbaseHeld(cfg) || isRobinhoodHeld(cfg)) return false;
  return true;
}
/** Coinbase's read-only balance applies only to Coinbase-held entries, never to Robinhood or other memo addresses. */
export function usesCoinbaseBalance(cfg) {
  return isCoinbaseHeld(cfg);
}

/** Public deposit addresses for BTC and XRP only. Drops balances and every other currency. */
export function publicBtcXrpAddresses(accounts, addressLists) {
  const out = [];
  const byId = addressLists || {};
  for (const acct of accounts || []) {
    const currency = String((acct && (acct.currency || (acct.balance && acct.balance.currency))) || "").toUpperCase();
    if (currency !== "BTC" && currency !== "XRP") continue;
    const id = acct && acct.id;
    const list = (id && byId[id] && (byId[id].data || byId[id])) || [];
    const rows = Array.isArray(list) ? list : [];
    for (const row of rows) {
      if (!row || !row.address) continue;
      const rec = {
        currency,
        address: String(row.address),
        network: String(row.network || row.network_id || row.resource || "" ) || null,
      };
      const tag = row.destination_tag != null && row.destination_tag !== "" ? String(row.destination_tag)
        : (row.destinationTag != null && row.destinationTag !== "" ? String(row.destinationTag) : null);
      if (currency === "XRP" && tag) rec.destination_tag = tag;
      else if (tag) rec.destination_tag = tag;
      out.push(rec);
    }
  }
  return out;
}

async function cdpFetch(env, method, host, path, { headers } = {}) {
  const jwt = await buildCdpJwt(String(env.CDP_API_KEY_ID).trim(), env.CDP_API_KEY_SECRET, method, host, path.split("?")[0]);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await fetch(`https://${host}${path}`, {
      method,
      headers: { Authorization: "Bearer " + jwt, Accept: "application/json", ...(headers || {}) },
      signal: ctl.signal,
    });
    let data = {};
    try { data = await res.json(); } catch { data = {}; }
    return { res, data };
  } finally { clearTimeout(timer); }
}

export function createCoinbase({ json, rateLimit, loadConfig, normalizeSolAddress }) {
  const evmOk = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ""));
  async function destination(env, family) {
    const cfg = await loadConfig(env);
    if (family === "solana") return normalizeSolAddress(cfg.solAddress);
    return evmOk(cfg.address) ? cfg.address : null;
  }
  const short = (a) => (a && a.length > 12 ? a.slice(0, 6) + "…" + a.slice(-4) : a || "");

  async function status(env, cors) {
    const addrs = {};
    for (const f of ["evm", "solana"]) addrs[f] = await destination(env, f);
    return json({
      configured: cdpConfigured(env),
      options: COINBASE_OPTIONS.map((o) => ({ id: o.id, asset: o.asset, network: o.network, label: o.label, note: o.note || null, ready: !!addrs[o.family], to: addrs[o.family] ? short(addrs[o.family]) : null })),
      sell: { supported: false, reason: SELL_NOTE },
    }, 200, cors);
  }

  async function session(request, env, cors, a) {
    let body = {};
    try { body = await request.json(); } catch { body = {}; }
    const mode = String(body.mode || "");
    if (mode === "sell") return json({ error: "sell_unavailable", message: SELL_NOTE }, 409, cors);
    if (mode !== "buy" && mode !== "deposit") return json({ error: "bad_mode" }, 400, cors);
    const opt = COINBASE_OPTIONS.find((o) => o.id === String(body.option || ""));
    if (!opt) return json({ error: "bad_option" }, 400, cors);
    let amount = null;
    if (body.amountUsd !== undefined && body.amountUsd !== null && body.amountUsd !== "") {
      amount = Number(body.amountUsd);
      if (!Number.isFinite(amount) || amount < 1 || amount > 10000) return json({ error: "bad_amount", message: "Enter an amount from $1 to $10,000, or leave it blank." }, 400, cors);
      amount = Math.round(amount * 100) / 100;
    }
    if (!cdpConfigured(env)) return json({ error: "coinbase_not_configured", message: "Coinbase not connected yet" }, 503, cors);
    // Destination comes only from the wallet's own saved config, never from the request.
    const to = await destination(env, opt.family);
    if (!to) return json({ error: "wallet_address_missing", message: opt.family === "solana" ? "The Solana wallet address isn't set up yet." : "The wallet address isn't set up yet." }, 409, cors);
    if (!(await rateLimit(env, "coinbase:" + a.payload.sub, 10, 3600)) || !(await rateLimit(env, "coinbase-day:" + a.payload.sub, 40, 86400))) {
      return json({ error: "rate_limited", message: "Too many Coinbase sessions. Try again in a bit." }, 429, cors);
    }
    let jwt;
    try { jwt = await buildCdpJwt(String(env.CDP_API_KEY_ID).trim(), env.CDP_API_KEY_SECRET, "POST", CDP_HOST, TOKEN_PATH); }
    catch { return json({ error: "coinbase_key_invalid", message: "The Coinbase API key secret isn't in a format this dashboard can read." }, 500, cors); }
    const ip = request.headers.get("CF-Connecting-IP") || "";
    const payload = { addresses: [{ address: to, blockchains: [opt.network] }], assets: [opt.asset] };
    if (ip) payload.clientIp = ip;
    let res, data = {};
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 10000);
    try {
      res = await fetch(`https://${CDP_HOST}${TOKEN_PATH}`, { method: "POST", headers: { Authorization: "Bearer " + jwt, "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: ctl.signal });
      try { data = await res.json(); } catch { data = {}; }
    } catch { return json({ error: "coinbase_unreachable", message: "Couldn't reach Coinbase. Try again." }, 502, cors); }
    finally { clearTimeout(timer); }
    if (!res.ok || !data || !data.token) {
      const hint = res.status === 401 || res.status === 403 ? "Coinbase rejected the API key. Check the key ID, secret, and its permissions in the CDP portal." : "Coinbase couldn't start the session.";
      console.error("coinbase token error", res.status, String((data && (data.message || data.error)) || "").slice(0, 120));
      return json({ error: "coinbase_error", status: res.status, message: hint }, 502, cors);
    }
    const q = new URLSearchParams({ sessionToken: data.token, defaultNetwork: opt.network, defaultAsset: opt.asset, defaultExperience: mode === "deposit" ? "send" : "buy", fiatCurrency: "USD", partnerUserRef: ("dap-" + String(a.payload.sub || "owner")).slice(0, 48), redirectUrl: REDIRECT_URL });
    if (amount && mode === "buy") q.set("presetFiatAmount", String(amount));
    return json({ ok: true, url: `${PAY_URL}?${q}`, expiresInSec: 300, destination: { network: opt.network, asset: opt.asset, address: to, short: short(to) } }, 200, cors);
  }


  async function keyPermissions(request, env, cors, a) {
    if (!(await rateLimit(env, "coinbase-perms:" + a.payload.sub, 10, 3600))) {
      return json({ error: "rate_limited", can_view: null, can_trade: null, can_transfer: null }, 429, cors);
    }
    if (!cdpConfigured(env)) {
      return json({ error: "coinbase_not_configured", can_view: null, can_trade: null, can_transfer: null }, 503, cors);
    }
    let pack;
    try { pack = await cdpFetch(env, "GET", ADV_HOST, KEY_PERM_PATH); }
    catch (e) {
      if (e && e.message === "invalid_key_format") return json({ error: "coinbase_key_invalid", can_view: null, can_trade: null, can_transfer: null }, 500, cors);
      return json({ error: "coinbase_unreachable", can_view: null, can_trade: null, can_transfer: null }, 502, cors);
    }
    const { res, data } = pack;
    const code = (data && (data.error || data.code || data.error_details || data.message)) || (res && !res.ok ? String(res.status) : null);
    if (!res.ok) {
      return json({ error: "coinbase_error", code: code != null ? String(code).slice(0, 80) : String(res.status), can_view: null, can_trade: null, can_transfer: null }, res.status === 401 || res.status === 403 ? 401 : 502, cors);
    }
    const can_view = boolOrNull(data && data.can_view);
    const can_trade = boolOrNull(data && data.can_trade);
    const can_transfer = boolOrNull(data && data.can_transfer);
    const body = { can_view, can_trade, can_transfer };
    if (can_view !== true) return json(body, 200, cors);

    // View-only follow-up: paginated BTC and XRP public deposit addresses. No other currencies, no balances, no saves.
    try {
      const listed = await listBtcXrpAccounts(env);
      Object.assign(body, publicCoinbaseDiag(listed));
      if (!listed.ok && !(listed.accounts && listed.accounts.length)) {
        body.addresses_error = listed.lastCode || listed.code || "coinbase_error";
        return json(body, 200, cors);
      }
      const wanted = (listed.accounts || []).filter((row) => {
        const c = accountCurrency(row);
        return c === "BTC" || c === "XRP";
      });
      const lists = {};
      for (const a2 of wanted) {
        if (!a2 || !a2.id) continue;
        const ad = await cdpFetch(env, "GET", ADV_HOST, V2_ACCOUNTS + "/" + encodeURIComponent(a2.id) + "/addresses", { headers: { "CB-VERSION": V2_VERSION } });
        if (!ad.res.ok) {
          body.addresses_error = String((ad.data && (ad.data.error || ad.data.code || ad.data.message)) || ad.res.status).slice(0, 80);
          continue;
        }
        lists[a2.id] = ad.data;
      }
      body.addresses = publicBtcXrpAddresses(wanted, lists);
    } catch (e) {
      if (e && e.message === "invalid_key_format") body.addresses_error = "coinbase_key_invalid";
      else body.addresses_error = "coinbase_unreachable";
    }
    return json(body, 200, cors);
  }

  async function balances(request, env, cors, a) {
    if (!(await rateLimit(env, "coinbase-bal:" + a.payload.sub, 20, 3600))) {
      return json({ error: "rate_limited", ok: false, btc: null, xrp: null }, 429, cors);
    }
    const v = await readBtcXrpBalances(env);
    return json(v, v.error === "coinbase_not_configured" ? 503 : 200, cors);
  }

  return {
    async handle(request, url, env, cors, auth) {
      const a = await auth.user(request);
      if (a.response) return a.response;
      if (url.pathname === "/coinbase/status" && request.method === "GET") return status(env, cors);
      if (url.pathname === "/coinbase/key-permissions" && request.method === "GET") return keyPermissions(request, env, cors, a);
      if (url.pathname === "/coinbase/balances" && request.method === "GET") return balances(request, env, cors, a);
      if (url.pathname === "/coinbase/session" && request.method === "POST") return session(request, env, cors, a);
      return json({ error: "not_found" }, 404, cors);
    },
  };
}
