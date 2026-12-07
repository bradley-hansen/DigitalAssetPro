// Cash card (TD Bank via Plaid). READ ONLY: link, read checking/savings available balances, disconnect.
// There is no transfer, payment, or auth-numbers route here, and the Plaid access_token is stored only in Worker KV.
// It is never returned to the browser and never logged.
//
//   GET  /cash/status       owner. Cached view (no Plaid call): {configured, env, sandbox, connected, needsReconnect,
//                           envMismatch, institution, accounts, totalAvailable, asOf}
//   POST /cash/link-token   owner + fresh 2FA. {mode?:"update"} -> {link_token}. Products ["auth"], country US.
//   POST /cash/exchange     owner + fresh 2FA. {public_token, institution?} exchanges server side, saves the token, reads balances.
//   POST /cash/refresh      owner. Reads accounts/balance/get now (one billable Plaid call per tap).
//   POST /cash/disconnect   owner + fresh 2FA. item/remove, then deletes the stored token.
//
// Secrets (Bradley adds them in Cloudflare): PLAID_CLIENT_ID, PLAID_SECRET, PLAID_ENV ("sandbox" or "production";
// may be a secret or plain text; default production when missing).

const ITEM_KEY = "cash:plaid-item";
const LAST_KEY = "cash:plaid-last";
const PENDING_KEY = "cash:link-pending";
const HOSTS = { sandbox: "sandbox.plaid.com", production: "production.plaid.com" };

// Never log or return the raw PLAID_ENV value. Health only exposes length + whether it names a known env.
const KNOWN_PLAID_ENV = new Set(["sandbox", "production", "development"]);
function normalizePlaidEnvToken(raw) {
  let v = String(raw ?? "").replace(/^﻿/, "").replace(/[\u200B-\u200D\uFEFF\u00A0]/g, " ").trim();
  v = v.replace(/^['"`]+|['"`]+$/g, "").trim();
  const m = /^(?:plaid[_-]?env)\s*=\s*(.+)$/i.exec(v);
  if (m) v = m[1].trim().replace(/^['"`]+|['"`]+$/g, "").trim();
  return v.toLowerCase();
}
export function plaidEnv(env) {
  const t = normalizePlaidEnvToken((env && env.PLAID_ENV) || "");
  if (t === "sandbox" || t.includes("sandbox")) return "sandbox";
  return "production";
}
export function plaidEnvLen(env) {
  return String((env && env.PLAID_ENV) != null ? env.PLAID_ENV : "").length;
}
export function plaidEnvKnown(env) {
  return KNOWN_PLAID_ENV.has(normalizePlaidEnvToken((env && env.PLAID_ENV) || ""));
}
export function plaidConfigured(env) {
  return !!(env && String(env.PLAID_CLIENT_ID || "").trim() && String(env.PLAID_SECRET || "").trim());
}

const KEY_MSG = "Plaid rejected the keys. Check PLAID_CLIENT_ID, PLAID_SECRET and PLAID_ENV in Cloudflare (a sandbox secret only works with sandbox).";
const ERR = {
  ITEM_LOGIN_REQUIRED: { short: "TD Bank needs you to sign in again (%c).", message: "TD Bank needs you to sign in again.", reconnect: true },
  INVALID_API_KEYS: { short: "Plaid keys rejected (%c). Check PLAID_ENV.", message: KEY_MSG },
  INVALID_CLIENT_ID: { short: "Plaid keys rejected (%c). Check PLAID_ENV.", message: KEY_MSG },
  INVALID_SECRET: { short: "Plaid keys rejected (%c). Check PLAID_ENV.", message: KEY_MSG },
  INSTITUTION_DOWN: { short: "TD Bank isn't responding (%c).", message: "TD Bank isn't responding through Plaid right now. Try again later." },
  INSTITUTION_NOT_RESPONDING: { short: "TD Bank isn't responding (%c).", message: "TD Bank isn't responding through Plaid right now. Try again later." },
  INSTITUTION_NOT_AVAILABLE: { short: "TD Bank isn't available (%c).", message: "TD Bank isn't available through Plaid right now. Try again later." },
  RATE_LIMIT_EXCEEDED: { short: "Too many requests (%c). Try again in a minute.", message: "Plaid says too many requests. Wait a minute and try again." },
};
const PROD_NOT_APPROVED = new Set(["UNAUTHORIZED_ENVIRONMENT", "INVALID_PRODUCT", "PRODUCT_NOT_ENABLED", "ADDITIONAL_CONSENT_REQUIRED", "ACCESS_NOT_GRANTED"]);

/** Plain-English error from a Plaid error body. Only ever reads error_code / error_type. */
export function describePlaidError(data, env = "production") {
  const code = String((data && data.error_code) || "").toUpperCase().replace(/[^A-Z_]/g, "").slice(0, 60) || "UNKNOWN";
  const sub = (t) => String(t || "").replace(/%c/g, code);
  if (PROD_NOT_APPROVED.has(code)) {
    return { code, reconnect: false,
      short: "Production access not approved (" + code + "). Check PLAID_ENV.",
      message: env === "production"
        ? "Plaid hasn't approved production access for this on your account yet. Finish Plaid's production request, or set PLAID_ENV to sandbox."
        : "Plaid says this product isn't enabled for your account (" + code + ")." };
  }
  const m = ERR[code];
  if (m) return { code, reconnect: !!m.reconnect, short: sub(m.short), message: m.message };
  const fallback = "Plaid returned an error (" + code + ").";
  return { code, reconnect: false, short: fallback, message: fallback };
}

async function sha256Hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function plaid(env, path, body) {
  const host = HOSTS[plaidEnv(env)];
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch("https://" + host + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json", Accept: "application/json",
        "PLAID-CLIENT-ID": String(env.PLAID_CLIENT_ID).trim(), "PLAID-SECRET": String(env.PLAID_SECRET).trim(),
      },
      body: JSON.stringify(body || {}),
      signal: ctl.signal,
    });
    let data = {};
    try { data = await res.json(); } catch { data = {}; }
    return { ok: res.ok, status: res.status, data };
  } finally { clearTimeout(timer); }
}

const cleanName = (s) => String(s == null ? "" : s).replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
const cleanMask = (s) => String(s == null ? "" : s).replace(/[^0-9A-Za-z]/g, "").slice(0, 8);

/** Checking + savings only. Never invents an available balance: null stays null and is left out of the total. */
export function summarizeBalances(accounts) {
  const out = [];
  let total = 0;
  let counted = 0;
  for (const a of accounts || []) {
    if (!a || a.type !== "depository") continue;
    const sub = String(a.subtype || "").toLowerCase();
    if (sub !== "checking" && sub !== "savings") continue;
    const b = a.balances || {};
    if (b.iso_currency_code && b.iso_currency_code !== "USD") continue;
    const avail = typeof b.available === "number" && Number.isFinite(b.available) ? Math.round(b.available * 100) / 100 : null;
    if (avail != null) { total += avail; counted++; }
    out.push({ name: cleanName(a.name || a.official_name || (sub === "savings" ? "Savings" : "Checking")), mask: cleanMask(a.mask), subtype: sub, available: avail });
  }
  return { accounts: out, totalAvailable: out.length && counted ? Math.round(total * 100) / 100 : null };
}

async function readJson(env, key) {
  try { return JSON.parse((await env.OTP_KV.get(key)) || "null"); } catch { return null; }
}

export function createPlaidRoutes({ json, rateLimit }) {
  async function view(env) {
    const cur = plaidEnv(env);
    const item = await readJson(env, ITEM_KEY);
    const base = { configured: plaidConfigured(env), env: cur, sandbox: cur === "sandbox", connected: false, needsReconnect: false, envMismatch: false, institution: null, accounts: [], totalAvailable: null, asOf: null };
    if (!item || !item.access_token) return base;
    if (item.env !== cur) return { ...base, envMismatch: true };
    const last = await readJson(env, LAST_KEY);
    const ok = last && last.env === cur;
    return {
      ...base, connected: true, needsReconnect: !!item.needsReconnect, institution: cleanName(item.institution) || "TD Bank",
      accounts: ok ? last.accounts || [] : [], totalAvailable: ok ? last.totalAvailable : null, asOf: ok ? last.asOf : null,
    };
  }

  async function readBalances(env, item) {
    const r = await plaid(env, "/accounts/balance/get", { access_token: item.access_token });
    if (!r.ok) {
      const d = describePlaidError(r.data, plaidEnv(env));
      console.error("plaid balance error", d.code);
      if (d.code === "ITEM_LOGIN_REQUIRED") await env.OTP_KV.put(ITEM_KEY, JSON.stringify({ ...item, needsReconnect: true }));
      return { error: d };
    }
    const s = summarizeBalances(r.data && r.data.accounts);
    const snap = { env: plaidEnv(env), asOf: new Date().toISOString(), accounts: s.accounts, totalAvailable: s.totalAvailable };
    await env.OTP_KV.put(LAST_KEY, JSON.stringify(snap));
    if (item.needsReconnect) await env.OTP_KV.put(ITEM_KEY, JSON.stringify({ ...item, needsReconnect: false }));
    return { snap };
  }

  const fail = (d, cors, status = 502) => json({ error: "plaid_error", code: d.code, short: d.short || d.message, message: d.message, reconnect: !!d.reconnect }, status, cors);

  async function handle(request, url, env, cors, auth) {
    const a = await auth.user(request);
    if (a.response) return a.response;
    const corsNs = { ...cors, "Cache-Control": "private, no-store, no-cache" };
    const path = url.pathname.replace(/\/$/, "");

    if (path === "/cash/status" && request.method === "GET") return json(await view(env), 200, corsNs);
    if (request.method !== "POST") return json({ error: "not_found" }, 404, cors);

    let body = {};
    try { body = await request.json(); } catch { body = {}; }
    const needKeys = () => (plaidConfigured(env) ? null : json({ error: "plaid_not_configured", message: "Add your Plaid keys in Cloudflare first." }, 503, cors));
    const tooMany = async (name, n) => !(await rateLimit(env, name + ":" + a.payload.sub, n, 3600));

    if (path === "/cash/link-token") {
      const nk = needKeys(); if (nk) return nk;
      if (await tooMany("cash-link", 20)) return json({ error: "rate_limited" }, 429, cors);
      const f = await auth.fresh(request, a.payload, body);
      if (f.response) return f.response;
      const cur = plaidEnv(env);
      const item = await readJson(env, ITEM_KEY);
      const update = body && body.mode === "update";
      const payload = {
        client_name: "DigitalAssetPro", language: "en", country_codes: ["US"],
        user: { client_user_id: "dap-" + (await sha256Hex(String(a.payload.sub))).slice(0, 24) },
      };
      if (update) {
        if (!item || !item.access_token || item.env !== cur) return json({ error: "not_connected" }, 409, cors);
        payload.access_token = item.access_token;
      } else payload.products = ["auth"];
      const r = await plaid(env, "/link/token/create", payload);
      if (!r.ok || !r.data || !r.data.link_token) {
        const d = describePlaidError(r.data, cur); console.error("plaid link-token error", d.code); return fail(d, cors);
      }
      await env.OTP_KV.put(PENDING_KEY, update ? "update" : "connect", { expirationTtl: 1800 });
      return json({ ok: true, link_token: r.data.link_token, mode: update ? "update" : "connect", env: cur, ...(f.sess || {}) }, 200, corsNs);
    }

    if (path === "/cash/exchange") {
      const nk = needKeys(); if (nk) return nk;
      const cur = plaidEnv(env);
      const pub = body && typeof body.public_token === "string" ? body.public_token.trim() : "";
      if (!new RegExp("^public-" + cur + "-[A-Za-z0-9-]{8,80}$").test(pub)) return json({ error: "bad_public_token" }, 400, cors);
      if ((await env.OTP_KV.get(PENDING_KEY)) !== "connect") return json({ error: "no_link_in_progress", message: "Start Connect TD Bank again." }, 409, cors);
      if (await tooMany("cash-exchange", 10)) return json({ error: "rate_limited" }, 429, cors);
      const f = await auth.fresh(request, a.payload, body);
      if (f.response) return f.response;
      const ex = await plaid(env, "/item/public_token/exchange", { public_token: pub });
      if (!ex.ok || !ex.data || !ex.data.access_token) {
        const d = describePlaidError(ex.data, cur); console.error("plaid exchange error", d.code); return fail(d, cors);
      }
      const old = await readJson(env, ITEM_KEY);
      const item = { access_token: ex.data.access_token, item_id: String(ex.data.item_id || "").slice(0, 80), env: cur, institution: cleanName(body.institution) || "TD Bank", linkedAt: new Date().toISOString(), needsReconnect: false };
      await env.OTP_KV.put(ITEM_KEY, JSON.stringify(item));
      await env.OTP_KV.delete(PENDING_KEY);
      await env.OTP_KV.delete(LAST_KEY);
      if (old && old.access_token && old.env === cur) { try { await plaid(env, "/item/remove", { access_token: old.access_token }); } catch { /* best effort */ } }
      const bal = await readBalances(env, item);
      const v = await view(env);
      if (bal.error) return json({ ok: true, ...v, balanceError: { code: bal.error.code, message: bal.error.message, reconnect: !!bal.error.reconnect }, ...(f.sess || {}) }, 200, corsNs);
      return json({ ok: true, ...v, ...(f.sess || {}) }, 200, corsNs);
    }

    if (path === "/cash/refresh") {
      const nk = needKeys(); if (nk) return nk;
      if (await tooMany("cash-refresh", 30)) return json({ error: "rate_limited", message: "Too many refreshes. Try again in a bit." }, 429, cors);
      const item = await readJson(env, ITEM_KEY);
      if (!item || !item.access_token || item.env !== plaidEnv(env)) return json({ error: "not_connected" }, 409, cors);
      const bal = await readBalances(env, item);
      if (bal.error) return fail(bal.error, cors);
      return json({ ok: true, ...(await view(env)) }, 200, corsNs);
    }

    if (path === "/cash/disconnect") {
      if (await tooMany("cash-disconnect", 10)) return json({ error: "rate_limited" }, 429, cors);
      const f = await auth.fresh(request, a.payload, body);
      if (f.response) return f.response;
      const item = await readJson(env, ITEM_KEY);
      if (item && item.access_token && item.env === plaidEnv(env) && plaidConfigured(env)) {
        const r = await plaid(env, "/item/remove", { access_token: item.access_token });
        if (!r.ok) {
          const d = describePlaidError(r.data, plaidEnv(env));
          if (d.code !== "ITEM_NOT_FOUND" && d.code !== "INVALID_ACCESS_TOKEN") { console.error("plaid remove error", d.code); return fail(d, cors); }
        }
      }
      await env.OTP_KV.delete(ITEM_KEY);
      await env.OTP_KV.delete(LAST_KEY);
      await env.OTP_KV.delete(PENDING_KEY);
      return json({ ok: true, ...(await view(env)), ...(f.sess || {}) }, 200, corsNs);
    }

    return json({ error: "not_found" }, 404, cors);
  }
  return { handle };
}
