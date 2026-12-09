// dap-otp: sign-up verification backend for DigitalAssetPro.io (Cloudflare Worker)
//
// Flow (all steps required, in order):
//   POST /otp/send       {email}                 -> emails a 6-digit code (Resend)
//   POST /otp/verify     {email, code}           -> marks email verified (30 min)
//   POST /phone/send     {email, phone}          -> texts a code (Twilio Verify)
//   POST /phone/verify   {email, phone, code}    -> marks phone verified (30 min)
//   POST /account/create {email, phone, password, name?} -> creates the Firebase user
//   GET|PUT|DELETE /account/avatar  owner Firebase session (no 2FA); profile photo in OTP_KV (acct:avatar:{uid}), max 200KB jpeg/png/webp
//
// Secrets: DAP_RESEND_API_KEY, DAP_TWILIO_ACCOUNT_SID, DAP_TWILIO_AUTH_TOKEN, optional DAP_OTP_PEPPER,
//          optional DAP_TWILIO_VERIFY_SID, optional DAP_FIREBASE_SERVICE_ACCOUNT (JSON),
//          DAP_SYNC_TOKEN (bearer for POST /rh/snapshot).
// DAP_TWILIO_ACCOUNT_SID may be a Twilio API Key SID (SK...) with DAP_TWILIO_AUTH_TOKEN as the key secret.
// Verify v2 URLs do not include an Account SID, so an AC... SID is not required here.
// Vars:    FIREBASE_API_KEY, FIREBASE_PROJECT_ID, FROM_EMAIL, DAP_OWNER_EMAILS (comma-separated emails and/or UIDs)
// KV:      OTP_KV
//
// Robinhood snapshot (MCP account only):
//   POST /rh/snapshot   Authorization: Bearer DAP_SYNC_TOKEN
//                       {total, buyingPower, holdings:[...], asOf, requestId?, transactions?:[{id, symbol, assetClass?, side|type, qty, price?, value?, status, createdAt?, filledAt?, at?}]}
//   GET  /chart?symbol=STRK&range=1d|7d|1m|1y|all[&asset=stock]   price history (public market data via chart.js;
//                       owner + 2FA like /recs, or the bot Bearer token)
//   GET  /quotes?symbols=STRK:crypto,KO:stock   live prices (same sources and auth as /chart)
//   GET  /rh/snapshot , GET /bot/rh/snapshot
//                       Authorization: Bearer DAP_SYNC_TOKEN  (read back the stored snapshot)
//                       Holdings P/L on the dashboard is value - costBasis (costBasis = averageCost * qty when only average cost is sent).
//                       dayChange is stored but is not used as total gain. assetClass "crypto" labels quantity as coins, not shares.
//   GET  /rh/balance    Authorization: Bearer <Firebase ID token>; allowlisted owners only;
//                       plus X-DAP-MFA: <2FA session token> when the user has 2FA on
//   POST /rh/refresh    same gate as /rh/balance; 60s cooldown (KV rh:refresh:last).
//                       Signs and POSTs {type:"balance_refresh", requestId, requestedAt} to
//                       DAP_ORDER_WEBHOOK_URL (same HMAC as order webhooks). Does not place orders.
//                       Returns {ok, requestId, cooldownSec}. 429 {error:"cooldown", retryAfterSec, cooldownSec}.
//   GET  /rh/history    same gate as /rh/balance; ?range=1w|1m|3m|6m|1y|all
//                       Each accepted POST /rh/snapshot also appends to KV rh:history.
//   GET  /activity?symbol=ETH
//                       Same gate as /wallet (owner + 2FA, or bot token). Transaction history for one
//                       asset: Robinhood MCP ••6892 fills from snapshot.transactions + the DAP /orders
//                       queue, plus hot-wallet orders and on-chain transfers for the configured 0x
//                       address. Never talks to Robinhood and never places an order.
//                       Snapshot reads use KV cacheTtl 30s (the minimum): KV always caches at the edge
//                       (default 60s), so a colo that already served the previous snap can lag a write.
//                       If the bot includes requestId on the snapshot, it is stored and returned on GET /rh/balance.
//
// Custom 2FA (SMS via Twilio Verify + TOTP): see mfa.js for the /mfa/* endpoints.
// Recommendations: POST /bot/recs (Bearer DAP_SYNC_TOKEN) stores the value engine's JSON;
//   GET /recs (owner + 2FA, same gate as /orders) returns it.
// Order queue (approval-based, KV only): see orders.js for /orders, /bot/orders, and GET /bot/webhook-secret.
// Coinbase Onramp (Deposit + Buy & Sell buttons): see coinbase.js for GET /coinbase/status, GET /coinbase/key-permissions, GET /coinbase/balances, and POST /coinbase/session.
//   Secrets CDP_API_KEY_ID and CDP_API_KEY_SECRET (Bradley adds them); until then it answers coinbase_not_configured.
// Hot wallet (BSC BABYDOGE, Ethereum SHIB/PEPE, read-only Solana via solAddress; secret HOT_WALLET_PK, address in KV): see wallet.js for /wallet and /bot/wallet/*.

import { createMfa } from "./mfa.js";
import { createOrders, pickupWebhookSecret, notifyBalanceRefresh } from "./orders.js";
import { createAi } from "./ai.js";
import { createChart } from "./chart.js";
import { createWallet, keyAddress, loadConfig as loadWalletConfig, normalizeSolAddress } from "./wallet.js";
import { createCoinbase, cdpConfigured } from "./coinbase.js";
import { createPlaidRoutes, plaidConfigured, plaidEnv, plaidEnvLen, plaidEnvKnown } from "./plaid.js";
import { createApprovals } from "./approvals.js";
import { createActivity, mergeRhTransactions } from "./activity.js";
import { createAvatar } from "./avatar.js";
export { GeminiGuard } from "./guard.js";

const ALLOWED_ORIGINS = ["https://digitalassetpro.io", "https://www.digitalassetpro.io"];
const OTP_TTL = 600;          // 10 minutes
const VERIFIED_TTL = 1800;    // 30 minutes to finish sign-up after verifying
const MAX_ATTEMPTS = 5;

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, phone: !!(env.DAP_TWILIO_ACCOUNT_SID && env.DAP_TWILIO_AUTH_TOKEN), email: !!env.DAP_RESEND_API_KEY, admin: !!env.DAP_FIREBASE_SERVICE_ACCOUNT, snapshot: !!env.DAP_SYNC_TOKEN, mfa: !!(env.DAP_MFA_KEY || env.DAP_OTP_PEPPER || env.DAP_SYNC_TOKEN), orders: true, recs: true, ai: !!env.GEMINI_API_KEY, aiGuard: !!env.GEMINI_GUARD, orderWebhook: !!env.DAP_ORDER_WEBHOOK_URL, walletKey: !!keyAddress(env) && keyAddress(env) !== "invalid", coinbase: cdpConfigured(env), plaid: plaidConfigured(env), plaidEnv: plaidEnv(env), plaidEnvSet: !!String((env && env.PLAID_ENV) || "").trim(), plaidEnvLen: plaidEnvLen(env), plaidEnvKnown: plaidEnvKnown(env), mfaKey: env.DAP_MFA_KEY ? "dedicated" : env.DAP_OTP_PEPPER ? "pepper" : env.DAP_SYNC_TOKEN ? "sync" : "none" }, 200, cors);
    }

    if (url.pathname.startsWith("/passkey/")) {
      if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      if (request.method !== "POST") return json({ error: "not_found" }, 404, cors);
      try { return await mfa.handlePublic(request, url.pathname, env, cors, request.headers.get("CF-Connecting-IP") || "unknown"); }
      catch (err) { console.error(err && err.stack || err); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname.startsWith("/mfa/")) {
      if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      if (request.method !== "POST" && !(request.method === "GET" && url.pathname === "/mfa/status")) return json({ error: "not_found" }, 404, cors);
      try { return await mfa.handle(request, url.pathname, env, cors); }
      catch (err) { console.error(err && err.stack || err); return json({ error: String(err && err.message) === "mfa_key_missing" ? "mfa_setup" : "server_error" }, 500, cors); }
    }

    if (request.method === "GET" && url.pathname === "/rh/balance") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try { return await rhBalance(request, env, cors); }
      catch (err) { console.error(err && err.stack || err); return json({ error: "server_error" }, 500, cors); }
    }

    if (request.method === "GET" && url.pathname === "/rh/history") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try { return await rhHistory(request, url, env, cors); }
      catch (err) { console.error(err && err.stack || err); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname === "/bot/webhook-secret") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      if (request.method !== "GET") return json({ error: "not_found" }, 404, cors);
      try {
        if (!(await syncAuth(request, env))) return json({ error: "unauthorized" }, 401, cors);
        return await pickupWebhookSecret(env, cors);
      } catch (err) { console.error(err && err.stack || err); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname === "/chart" || url.pathname === "/quotes") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try {
        if (!(await syncAuth(request, env))) {
          const a = await ownerAuth(request, env, cors);
          if (a.response) return a.response;
        }
        return url.pathname === "/quotes" ? await chart.handleQuotes(request, url, env, cors) : await chart.handle(request, url, env, cors);
      } catch (err) { console.error(err && err.stack || err); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname.startsWith("/approvals/") || url.pathname === "/bot/approvals" || url.pathname.startsWith("/bot/approvals/")) {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try { return await approvals.handle(request, url, env, ctx, cors, { user: (r) => ownerAuth(r, env, cors), bot: (r) => syncAuth(r, env), code: (r, claims, body) => mfa.requireCode(r, env, claims, body, cors) }); }
      catch (err) { console.error("approvals route error", String(err && err.message || "error").slice(0, 120)); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname === "/orders" || url.pathname.startsWith("/orders/") || url.pathname === "/bot/orders" || url.pathname.startsWith("/bot/orders/")) {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try { return await orders.handle(request, url, env, ctx, cors, { user: (r) => ownerAuth(r, env, cors), bot: (r) => syncAuth(r, env) }); }
      catch (err) { console.error(err && err.stack || err); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname === "/coinbase/status" || url.pathname === "/coinbase/session" || url.pathname === "/coinbase/key-permissions" || url.pathname === "/coinbase/balances") {
      // CDP security requirements: browser calls only from digitalassetpro.io (no "*" CORS), owner + 2FA only.
      if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try { return await coinbase.handle(request, url, env, cors, { user: (r) => ownerAuth(r, env, cors) }); }
      catch (err) { console.error("coinbase route error", String(err && err.message || "error").slice(0, 120)); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname === "/cash/status" || url.pathname === "/cash/link-token" || url.pathname === "/cash/exchange" || url.pathname === "/cash/refresh" || url.pathname === "/cash/disconnect") {
      // Cash card (TD Bank via Plaid, read only). Owner only; connect/disconnect need a fresh 2FA check. Token stays in KV.
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try { return await plaidRoutes.handle(request, url, env, cors, { user: (r) => ownerAuth(r, env, cors), fresh: (r, claims, body) => mfa.requireFresh(r, env, claims, body, cors) }); }
      catch (err) { console.error("cash route error", String(err && err.name || "error").slice(0, 60)); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname === "/wallet" || url.pathname.startsWith("/wallet/") || url.pathname === "/bot/wallet" || url.pathname.startsWith("/bot/wallet/")) {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try { return await wallet.handle(request, url, env, ctx, cors, { user: (r) => ownerAuth(r, env, cors), bot: (r) => syncAuth(r, env), fresh: (r, claims, body) => mfa.requireFresh(r, env, claims, body, cors), rhStatus: (claims) => mfa.rhStatus(env, claims), rhCode: (claims, which) => mfa.sendRobinhoodCode(env, claims, which, cors), all: (claims, body) => mfa.requireAllFactors(env, claims, body, cors) }); }
      catch (err) { console.error("wallet route error", String(err && err.message || "error").slice(0, 120)); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname.startsWith("/ai/") || url.pathname.startsWith("/bot/ai/")) {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try { return await ai.handle(request, url, env, ctx, cors, { user: (r) => ownerAuth(r, env, cors), bot: (r) => syncAuth(r, env) }); }
      catch (err) { console.error("ai route error", err && err.name || "error"); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname === "/bot/recs" || url.pathname === "/recs") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try {
        if (url.pathname === "/bot/recs") {
          if (request.method !== "POST") return json({ error: "not_found" }, 404, cors);
          if (!(await syncAuth(request, env))) return json({ error: "unauthorized" }, 401, cors);
          return await recsPut(request, env, cors);
        }
        if (request.method !== "GET") return json({ error: "not_found" }, 404, cors);
        const a = await ownerAuth(request, env, cors);
        if (a.response) return a.response;
        const raw = await env.OTP_KV.get(RECS_KV_KEY);
        if (!raw) return json({ error: "no_recs" }, 404, cors);
        return new Response(raw, { status: 200, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
      } catch (err) { console.error(err && err.stack || err); return json({ error: "server_error" }, 500, cors); }
    }

    if ((url.pathname === "/rh/snapshot" || url.pathname === "/bot/rh/snapshot") && request.method === "GET") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try {
        if (!(await syncAuth(request, env))) return json({ error: "unauthorized" }, 401, cors);
        const raw = await env.OTP_KV.get(RH_KV_KEY, { cacheTtl: 30 });
        if (!raw) return json({ error: "no_snapshot" }, 404, cors);
        return new Response(raw, { status: 200, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
      } catch (err) { console.error(err && err.stack || err); return json({ error: "server_error" }, 500, cors); }
    }

    if (request.method === "POST" && url.pathname === "/rh/snapshot") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      let snapBody;
      try { snapBody = await request.json(); } catch { return json({ error: "bad_json" }, 400, cors); }
      try { return await rhSnapshot(request, snapBody, env, cors); }
      catch (err) { console.error(err && err.stack || err); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname === "/rh/refresh") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      if (request.method !== "POST") return json({ error: "not_found" }, 404, cors);
      try { return await handleRhRefresh(request, env, ctx, cors, { user: (r) => ownerAuth(r, env, cors) }); }
      catch (err) { console.error(err && err.stack || err); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname === "/activity" || url.pathname === "/activity/requests") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try {
        if (request.method !== "GET" || !(await syncAuth(request, env))) {   // moving a Requests item is owner-only
          const a = await ownerAuth(request, env, cors);
          if (a.response) return a.response;
        }
        return await activity.handle(request, url, env, cors);
      } catch (err) { console.error("activity route error", String(err && err.message || "error").slice(0, 120)); return json({ error: "server_error" }, 500, cors); }
    }

    if (url.pathname === "/account/avatar" || url.pathname === "/account/avatar/") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);
      try { return await avatar.handle(request, url, env, cors, { user: (r) => ownerAuthNoMfa(r, env, cors) }); }
      catch (err) { console.error("avatar route error", String(err && err.message || "error").slice(0, 120)); return json({ error: "server_error" }, 500, cors); }
    }

    if (request.method !== "POST") return json({ error: "not_found" }, 404, cors);
    if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden_origin" }, 403, cors);

    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400, cors); }
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";

    try {
      switch (url.pathname) {
        case "/otp/send": return await otpSend(body, env, ip, cors);
        case "/otp/verify": return await otpVerify(body, env, cors);
        case "/phone/send": return await phoneSend(body, env, ip, cors);
        case "/phone/verify": return await phoneVerify(body, env, ip, cors);
        case "/account/create": return await accountCreate(body, env, ip, cors);
        default: return json({ error: "not_found" }, 404, cors);
      }
    } catch (err) {
      console.error(err && err.stack || err);
      return json({ error: "server_error" }, 500, cors);
    }
  },
};

/* ------------------------------ helpers ------------------------------ */
function corsHeaders(origin) {
  const h = { "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization, X-DAP-MFA, X-DAP-DEVICE", "Access-Control-Max-Age": "86400", "Vary": "Origin" };
  if (ALLOWED_ORIGINS.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store, no-cache", ...cors } });
}
const normEmail = (e) => String(e || "").trim().toLowerCase();
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 254;
const normPhone = (p) => String(p || "").replace(/[\s().-]/g, "");
const validPhone = (p) => /^\+[1-9]\d{7,14}$/.test(p);

// Hash pepper: DAP_OTP_PEPPER secret if set, else a random value generated once and kept in KV.
async function pepper(env) {
  if (env.DAP_OTP_PEPPER) return env.DAP_OTP_PEPPER;
  let p = await env.OTP_KV.get("cfg:pepper");
  if (!p) {
    const a = new Uint8Array(32);
    crypto.getRandomValues(a);
    p = [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
    await env.OTP_KV.put("cfg:pepper", p);
  }
  return p;
}

async function sha256(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function sixDigits() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return String(a[0] % 1000000).padStart(6, "0");
}
// Simple fixed-window rate limit in KV. Returns true if allowed.
async function rateLimit(env, key, limit, windowSec) {
  const k = "rl:" + key;
  const n = parseInt((await env.OTP_KV.get(k)) || "0", 10);
  if (n >= limit) return false;
  await env.OTP_KV.put(k, String(n + 1), { expirationTtl: Math.max(60, windowSec) });
  return true;
}

/* ------------------------------ email OTP ------------------------------ */
async function otpSend(body, env, ip, cors) {
  if (!env.DAP_RESEND_API_KEY) return json({ error: "email_setup" }, 503, cors);
  const email = normEmail(body.email);
  if (!validEmail(email)) return json({ error: "invalid_email" }, 400, cors);
  if (await env.OTP_KV.get("cool:" + email)) return json({ error: "too_soon" }, 429, cors);
  if (!(await rateLimit(env, "email:" + email, 5, 3600)) || !(await rateLimit(env, "ip:" + ip, 20, 3600))) {
    return json({ error: "rate_limited" }, 429, cors);
  }
  const code = sixDigits();
  const rec = { hash: await sha256(`${await pepper(env)}:${email}:${code}`), attempts: 0, exp: Date.now() + OTP_TTL * 1000 };
  await env.OTP_KV.put("otp:" + email, JSON.stringify(rec), { expirationTtl: OTP_TTL });
  await env.OTP_KV.put("cool:" + email, "1", { expirationTtl: 60 });

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.DAP_RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: env.FROM_EMAIL,
      to: [email],
      subject: `${code} is your DigitalAssetPro verification code`,
      text: `Your DigitalAssetPro verification code is ${code}. It expires in 10 minutes.\n\nIf you didn't request this, you can ignore this email.`,
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111"><p>Your DigitalAssetPro verification code is:</p><p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p><p>It expires in 10 minutes. If you didn't request this, you can ignore this email.</p></div>`,
    }),
  });
  if (!res.ok) {
    console.error("resend", res.status, await res.text());
    await env.OTP_KV.delete("otp:" + email);
    return json({ error: "email_send_failed" }, 502, cors);
  }
  return json({ ok: true }, 200, cors);
}

async function otpVerify(body, env, cors) {
  const email = normEmail(body.email);
  const code = String(body.code || "").trim();
  if (!validEmail(email) || !/^\d{6}$/.test(code)) return json({ error: "invalid_code" }, 400, cors);
  const raw = await env.OTP_KV.get("otp:" + email);
  if (!raw) return json({ error: "code_expired" }, 400, cors);
  const rec = JSON.parse(raw);
  if (rec.attempts >= MAX_ATTEMPTS) {
    await env.OTP_KV.delete("otp:" + email);
    return json({ error: "too_many_attempts" }, 429, cors);
  }
  const ok = timingSafeEqual(rec.hash, await sha256(`${await pepper(env)}:${email}:${code}`));
  if (!ok) {
    rec.attempts += 1;
    const ttl = Math.max(60, Math.floor((rec.exp - Date.now()) / 1000));
    if (rec.attempts >= MAX_ATTEMPTS) await env.OTP_KV.delete("otp:" + email);
    else await env.OTP_KV.put("otp:" + email, JSON.stringify(rec), { expirationTtl: ttl });
    return json({ error: "invalid_code", attemptsLeft: Math.max(0, MAX_ATTEMPTS - rec.attempts) }, 400, cors);
  }
  await env.OTP_KV.delete("otp:" + email);
  await env.OTP_KV.put("ev:" + email, "1", { expirationTtl: VERIFIED_TTL });
  return json({ ok: true }, 200, cors);
}


/* ------------------------------ Robinhood MCP approval: emailed code (third factor) ------------------------------ */
// The code goes ONLY to the signed-in owner's verified email (from the Firebase ID token, or the single email in DAP_OWNER_EMAILS
// when the token carries none). Never a client-supplied address. Stored hashed, single use, 10 min, 5 tries.
function rhOwnerEmail(env, claims) {
  const e = normEmail(claims && claims.email);
  if (validEmail(e) && claims.email_verified !== false) return e;
  const emails = ownerList(env).filter((x) => x.includes("@")).map(normEmail).filter(validEmail);
  const uid = String((claims && (claims.sub || claims.user_id)) || "");
  if (!e && emails.length === 1 && ownerList(env).includes(uid)) return emails[0];
  return "";
}
const maskEmail = (e) => { const [u, d] = String(e || "").split("@"); return u && d ? `${u[0]}•••@${d}` : ""; };
const rhEmail = {
  configured: (env, claims) => (env.DAP_RESEND_API_KEY && env.FROM_EMAIL && rhOwnerEmail(env, claims) ? maskEmail(rhOwnerEmail(env, claims)) : ""),
  async send(env, claims) {
    const email = rhOwnerEmail(env, claims);
    if (!env.DAP_RESEND_API_KEY || !env.FROM_EMAIL || !email) return { ok: false, error: "email_not_configured", status: 503 };
    const uid = claims.sub;
    if (await env.OTP_KV.get("rhem-cool:" + uid)) return { ok: false, error: "too_soon", status: 429 };
    const code = sixDigits();
    const rec = { hash: await sha256(`${await pepper(env)}:rh:${uid}:${email}:${code}`), attempts: 0, exp: Date.now() + OTP_TTL * 1000 };
    await env.OTP_KV.put("rhem:" + uid, JSON.stringify(rec), { expirationTtl: OTP_TTL });
    await env.OTP_KV.put("rhem-cool:" + uid, "1", { expirationTtl: 60 });
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.DAP_RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: env.FROM_EMAIL, to: [email],
        subject: `${code} is your DigitalAssetPro Robinhood address code`,
        text: `Your DigitalAssetPro code for approving a Robinhood MCP deposit address is ${code}. It expires in 10 minutes.\n\nIf you didn't request this, don't share the code. Someone may be trying to add an address to your wallet's Allow list.`,
        html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111"><p>Your code for approving a Robinhood MCP deposit address is:</p><p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p><p>It expires in 10 minutes. If you didn't request this, don't share it: someone may be trying to add an address to your wallet's Allow list.</p></div>`,
      }),
    });
    if (!res.ok) { console.error("resend rh", res.status); await env.OTP_KV.delete("rhem:" + uid); return { ok: false, error: "email_send_failed", status: 502 }; }
    return { ok: true, email: maskEmail(email) };
  },
  // consume=false only checks (a wrong code still counts as an attempt); consume=true also spends the code.
  async check(env, claims, code, consume) {
    const uid = claims.sub, email = rhOwnerEmail(env, claims);
    code = String(code || "").trim();
    if (!email || !/^\d{6}$/.test(code)) return { ok: false, error: "invalid_email_code" };
    const raw = await env.OTP_KV.get("rhem:" + uid);
    if (!raw) return { ok: false, error: "email_code_expired" };
    const rec = JSON.parse(raw);
    if (rec.attempts >= MAX_ATTEMPTS) { await env.OTP_KV.delete("rhem:" + uid); return { ok: false, error: "too_many_attempts" }; }
    if (!timingSafeEqual(rec.hash, await sha256(`${await pepper(env)}:rh:${uid}:${email}:${code}`))) {
      rec.attempts += 1;
      if (rec.attempts >= MAX_ATTEMPTS) await env.OTP_KV.delete("rhem:" + uid);
      else await env.OTP_KV.put("rhem:" + uid, JSON.stringify(rec), { expirationTtl: Math.max(60, Math.floor((rec.exp - Date.now()) / 1000)) });
      return { ok: false, error: "invalid_email_code" };
    }
    if (consume) await env.OTP_KV.delete("rhem:" + uid);
    return { ok: true };
  },
};

/* ------------------------------ phone (Twilio Verify) ------------------------------ */
function twilioAuth(env) {
  return "Basic " + btoa(`${env.DAP_TWILIO_ACCOUNT_SID}:${env.DAP_TWILIO_AUTH_TOKEN}`);
}
async function verifyServiceSid(env) {
  if (env.DAP_TWILIO_VERIFY_SID) return env.DAP_TWILIO_VERIFY_SID;
  const cached = await env.OTP_KV.get("cfg:twilio_verify_sid");
  if (cached) return cached;
  const list = await fetch("https://verify.twilio.com/v2/Services?PageSize=50", { headers: { Authorization: twilioAuth(env) } });
  if (!list.ok) throw new Error("twilio list services " + list.status);
  const found = ((await list.json()).services || []).find((s) => s.friendly_name === "DigitalAssetPro");
  let sid = found && found.sid;
  if (!sid) {
    const c = await fetch("https://verify.twilio.com/v2/Services", {
      method: "POST",
      headers: { Authorization: twilioAuth(env), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ FriendlyName: "DigitalAssetPro", CodeLength: "6" }),
    });
    if (!c.ok) throw new Error("twilio create service " + c.status);
    sid = (await c.json()).sid;
  }
  await env.OTP_KV.put("cfg:twilio_verify_sid", sid);
  return sid;
}

async function phoneSend(body, env, ip, cors) {
  if (!env.DAP_TWILIO_ACCOUNT_SID || !env.DAP_TWILIO_AUTH_TOKEN) return json({ error: "phone_setup" }, 503, cors);
  const email = normEmail(body.email);
  const phone = normPhone(body.phone);
  if (!(await env.OTP_KV.get("ev:" + email))) return json({ error: "email_not_verified" }, 400, cors);
  if (!validPhone(phone)) return json({ error: "invalid_phone" }, 400, cors);
  if (!(await rateLimit(env, "phone:" + phone, 5, 3600)) || !(await rateLimit(env, "pip:" + ip, 10, 3600))) {
    return json({ error: "rate_limited" }, 429, cors);
  }
  const sid = await verifyServiceSid(env);
  const r = await fetch(`https://verify.twilio.com/v2/Services/${sid}/Verifications`, {
    method: "POST",
    headers: { Authorization: twilioAuth(env), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ To: phone, Channel: "sms" }),
  });
  if (!r.ok) {
    const t = await r.text();
    console.error("twilio send", r.status, t);
    return json({ error: r.status === 400 ? "invalid_phone" : "sms_send_failed" }, r.status === 400 ? 400 : 502, cors);
  }
  return json({ ok: true }, 200, cors);
}

async function phoneVerify(body, env, ip, cors) {
  if (!env.DAP_TWILIO_ACCOUNT_SID || !env.DAP_TWILIO_AUTH_TOKEN) return json({ error: "phone_setup" }, 503, cors);
  const email = normEmail(body.email);
  const phone = normPhone(body.phone);
  const code = String(body.code || "").trim();
  if (!(await env.OTP_KV.get("ev:" + email))) return json({ error: "email_not_verified" }, 400, cors);
  if (!validPhone(phone) || !/^\d{4,10}$/.test(code)) return json({ error: "invalid_code" }, 400, cors);
  if (!(await rateLimit(env, "pcheck:" + phone, 10, 600))) return json({ error: "too_many_attempts" }, 429, cors);
  const sid = await verifyServiceSid(env);
  const r = await fetch(`https://verify.twilio.com/v2/Services/${sid}/VerificationCheck`, {
    method: "POST",
    headers: { Authorization: twilioAuth(env), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ To: phone, Code: code }),
  });
  if (r.status === 404) return json({ error: "code_expired" }, 400, cors);
  if (!r.ok) return json({ error: "invalid_code" }, 400, cors);
  const data = await r.json();
  if (data.status !== "approved") return json({ error: "invalid_code" }, 400, cors);
  await env.OTP_KV.put("pv:" + email, phone, { expirationTtl: VERIFIED_TTL });
  return json({ ok: true }, 200, cors);
}

/* ------------------------------ account creation ------------------------------ */
async function accountCreate(body, env, ip, cors) {
  const email = normEmail(body.email);
  const phone = normPhone(body.phone);
  const password = String(body.password || "");
  const name = String(body.name || "").trim().slice(0, 80);
  if (!(await rateLimit(env, "create:" + ip, 10, 3600))) return json({ error: "rate_limited" }, 429, cors);
  if (!(await env.OTP_KV.get("ev:" + email))) return json({ error: "email_not_verified" }, 400, cors);
  const verifiedPhone = await env.OTP_KV.get("pv:" + email);
  if (!verifiedPhone || verifiedPhone !== phone) return json({ error: "phone_not_verified" }, 400, cors);
  if (password.length < 8 || password.length > 128) return json({ error: "weak_password" }, 400, cors);

  let uid, admin = false;
  if (env.DAP_FIREBASE_SERVICE_ACCOUNT) {
    // Preferred: admin create with emailVerified + phoneNumber set server-side.
    admin = true;
    const token = await googleAccessToken(env);
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/accounts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, emailVerified: true, phoneNumber: phone, displayName: name || undefined }),
    });
    const d = await r.json();
    if (!r.ok) return json({ error: mapIdtError(d) }, 400, cors);
    uid = d.localId;
  } else {
    // Fallback: public-API-key sign-up (see README caveat).
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${env.FIREBASE_API_KEY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
    const d = await r.json();
    if (!r.ok) return json({ error: mapIdtError(d) }, 400, cors);
    uid = d.localId;
    if (name) {
      await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:update?key=${env.FIREBASE_API_KEY}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: d.idToken, displayName: name }),
      }).catch(() => {});
    }
  }
  // Record of the verified email + phone (also used when admin can't set fields).
  await env.OTP_KV.put("user:" + uid, JSON.stringify({ email, phone, emailVerifiedByOtp: true, phoneVerified: true, admin, createdAt: new Date().toISOString() }));
  await env.OTP_KV.delete("ev:" + email);
  await env.OTP_KV.delete("pv:" + email);
  return json({ ok: true, admin }, 200, cors);
}

function mapIdtError(d) {
  const m = (d && d.error && d.error.message) || "";
  if (m.startsWith("EMAIL_EXISTS")) return "email_exists";
  if (m.startsWith("PHONE_NUMBER_EXISTS")) return "phone_exists";
  if (m.startsWith("WEAK_PASSWORD")) return "weak_password";
  if (m.startsWith("OPERATION_NOT_ALLOWED") || m.startsWith("ADMIN_ONLY_OPERATION")) return "signup_disabled";
  console.error("identitytoolkit", m);
  return "create_failed";
}

// OAuth access token from a service-account JSON (RS256 JWT bearer flow).
async function googleAccessToken(env) {
  const cached = await env.OTP_KV.get("cfg:gtoken");
  if (cached) return cached;
  const sa = JSON.parse(env.DAP_FIREBASE_SERVICE_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const b64u = (o) => btoa(typeof o === "string" ? o : String.fromCharCode(...new Uint8Array(o))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const header = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64u(JSON.stringify({
    iss: sa.client_email, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
    scope: "https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform",
  }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${claims}`));
  const jwt = `${header}.${claims}.${b64u(sig)}`;
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error("google token " + r.status);
  await env.OTP_KV.put("cfg:gtoken", d.access_token, { expirationTtl: 3000 });
  return d.access_token;
}


/* ------------------------------ Robinhood snapshot ------------------------------ */
const RH_KV_KEY = "rh:snapshot";
const RH_HIST_KEY = "rh:history";
const RH_HIST_MAX = 2000;
const RH_HIST_DEDUPE_MS = 60 * 60 * 1000;
const RH_HIST_RANGES = { "1w": 7, "1m": 30, "3m": 90, "6m": 180, "1y": 365, all: null };

function dayKeyEt(iso) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

function historyPoint(total, buyingPower, t) {
  const ts = new Date(t);
  if (!Number.isFinite(total) || !Number.isFinite(buyingPower) || Number.isNaN(ts.getTime())) return null;
  return { t: ts.toISOString(), total, buyingPower };
}

function compactHistory(pts) {
  const out = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && last.total === p.total && last.buyingPower === p.buyingPower) {
      const dt = new Date(p.t).getTime() - new Date(last.t).getTime();
      if (dt >= 0 && dt < RH_HIST_DEDUPE_MS && dayKeyEt(last.t) === dayKeyEt(p.t)) continue;
    }
    out.push(p);
  }
  return out;
}

async function readHistory(env) {
  const raw = await env.OTP_KV.get(RH_HIST_KEY);
  if (!raw) return { points: [] };
  try {
    const h = JSON.parse(raw);
    return { points: Array.isArray(h && h.points) ? h.points : [] };
  } catch { return { points: [] }; }
}

async function writeHistory(env, points) {
  const compact = compactHistory(points).slice(-RH_HIST_MAX);
  const hist = { points: compact };
  await env.OTP_KV.put(RH_HIST_KEY, JSON.stringify(hist));
  return hist;
}

// If history is empty, seed from the current snapshot (real stored values only).
async function seedHistoryIfEmpty(env) {
  const hist = await readHistory(env);
  if (hist.points.length) return hist;
  const raw = await env.OTP_KV.get(RH_KV_KEY, { cacheTtl: 30 });
  if (!raw) return hist;
  let snap;
  try { snap = JSON.parse(raw); } catch { return hist; }
  const p = historyPoint(Number(snap.total), Number(snap.buyingPower), snap.asOf);
  if (!p) return hist;
  return writeHistory(env, [p]);
}

async function appendHistory(env, point) {
  const p = historyPoint(point.total, point.buyingPower, point.t);
  if (!p) return seedHistoryIfEmpty(env);
  const hist = await seedHistoryIfEmpty(env);
  const pts = hist.points.slice();
  pts.push(p);
  pts.sort((a, b) => new Date(a.t).getTime() - new Date(b.t).getTime());
  return writeHistory(env, pts);
}

async function rhHistory(request, url, env, cors) {
  const a = await ownerAuth(request, env, cors);
  if (a.response) return a.response;
  const range = (url.searchParams.get("range") || "all").toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(RH_HIST_RANGES, range)) return json({ error: "invalid_range" }, 400, cors);
  const hist = await seedHistoryIfEmpty(env);
  const days = RH_HIST_RANGES[range];
  let points = hist.points;
  if (days != null) {
    const cutoff = Date.now() - days * 86400000;
    points = points.filter((p) => new Date(p.t).getTime() >= cutoff);
  }
  return json({
    range,
    points,
    firstAt: (hist.points[0] && hist.points[0].t) || null,
    lastAt: (hist.points[hist.points.length - 1] && hist.points[hist.points.length - 1].t) || null,
  }, 200, cors);
}

const RECS_KV_KEY = "recs:latest";
const RECS_MAX_BYTES = 600000;

// POST /bot/recs (Bearer DAP_SYNC_TOKEN): store the engine's recommendation document.
async function recsPut(request, env, cors) {
  const text = await request.text();
  if (text.length > RECS_MAX_BYTES) return json({ error: "too_large" }, 413, cors);
  let doc;
  try { doc = JSON.parse(text); } catch { return json({ error: "bad_json" }, 400, cors); }
  if (!doc || !Array.isArray(doc.recs) || !doc.recs.length || doc.recs.length > 200) return json({ error: "invalid_recs" }, 400, cors);
  const gen = new Date(doc.generatedAt || "");
  if (Number.isNaN(gen.getTime())) return json({ error: "invalid_generatedAt" }, 400, cors);
  for (const r of doc.recs) {
    if (!r || typeof r.symbol !== "string" || !/^[A-Z0-9.\-]{1,12}$/.test(r.symbol) || typeof r.verdict !== "string") {
      return json({ error: "invalid_rec" }, 400, cors);
    }
  }
  doc.receivedAt = new Date().toISOString();
  const prev = await env.OTP_KV.get(RECS_KV_KEY);
  if (prev) await env.OTP_KV.put("recs:previous", prev);
  await env.OTP_KV.put(RECS_KV_KEY, JSON.stringify(doc));
  return json({ ok: true, count: doc.recs.length, generatedAt: gen.toISOString() }, 200, cors);
}
const JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

function bearer(request) {
  const h = request.headers.get("Authorization") || "";
  const m = /^Bearer\s+(\S+)/i.exec(h);
  return m ? m[1] : "";
}

function ownerList(env) {
  return String(env.DAP_OWNER_EMAILS || "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isOwner(env, payload) {
  const allowed = ownerList(env);
  if (!allowed.length) return false;
  const email = String(payload.email || "").toLowerCase();
  const uid = String(payload.sub || payload.user_id || "");
  return allowed.some((a) => a === uid || a.toLowerCase() === email);
}


export function normalizeRhHolding(h) {
  const symbol = String((h && h.symbol) || "").slice(0, 16);
  const qty = Number(h && h.qty) || 0;
  const value = Number(h && h.value) || 0;
  const assetClass = String((h && h.assetClass) || "").toLowerCase() === "crypto" ? "crypto" : "stock";
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  let averageCost = num(h && (h.averageCost != null ? h.averageCost : (h.avgCost != null ? h.avgCost : h.average_cost)));
  let costBasis = num(h && (h.costBasis != null ? h.costBasis : h.cost_basis));
  if (costBasis == null && averageCost != null) costBasis = averageCost * qty;
  if (averageCost == null && costBasis != null && qty) averageCost = costBasis / qty;
  const out = { symbol, qty, value, assetClass, dayChange: Number(h && h.dayChange) || 0 };
  if (averageCost != null) out.averageCost = averageCost;
  if (costBasis != null) out.costBasis = costBasis;
  return out;
}

export async function rhSnapshot(request, body, env, cors) {
  if (!env.DAP_SYNC_TOKEN) return json({ error: "sync_setup" }, 503, cors);
  const token = bearer(request);
  if (!token || token.length !== env.DAP_SYNC_TOKEN.length || !timingSafeEqual(token, env.DAP_SYNC_TOKEN)) {
    return json({ error: "unauthorized" }, 401, cors);
  }
  const total = Number(body.total);
  const buyingPower = Number(body.buyingPower);
  if (!Number.isFinite(total) || !Number.isFinite(buyingPower)) return json({ error: "invalid_snapshot" }, 400, cors);
  const holdingsIn = Array.isArray(body.holdings) ? body.holdings.slice(0, 200) : [];
  const holdings = holdingsIn.map(normalizeRhHolding).filter((h) => h.symbol);
  let asOf = body.asOf ? new Date(body.asOf) : new Date();
  if (Number.isNaN(asOf.getTime())) asOf = new Date();
  const snap = { total, buyingPower, holdings, asOf: asOf.toISOString() };
  if (body.requestId != null && String(body.requestId).trim()) {
    snap.requestId = String(body.requestId).trim().slice(0, 80);
  }
  await env.OTP_KV.put(RH_KV_KEY, JSON.stringify(snap));
  await appendHistory(env, { t: snap.asOf, total, buyingPower });
  // Optional fills from the hourly MCP sync (account ••6892 only). Omitting the field keeps last-good history.
  let txCount = null;
  if (Array.isArray(body.transactions) || Array.isArray(body.fills) || Array.isArray(body.orders)) {
    const incoming = body.transactions || body.fills || body.orders;
    const stored = await mergeRhTransactions(env, incoming);
    txCount = stored.length;
  }
  return json({ ok: true, asOf: snap.asOf, requestId: snap.requestId || null, transactions: txCount }, 200, cors);
}


const REFRESH_COOLDOWN_SEC = 60;
const REFRESH_KV = "rh:refresh:last";

/** Owner-gated balance refresh. auth.user is ownerAuth. Optional nowMs for tests. Never talks to Robinhood itself. */
export async function handleRhRefresh(request, env, ctx, cors, auth, nowMs = Date.now()) {
  const a = await auth.user(request);
  if (a.response) return a.response;
  if (!env.DAP_ORDER_WEBHOOK_URL) return json({ error: "webhook_setup" }, 503, cors);
  const last = Number((await env.OTP_KV.get(REFRESH_KV)) || 0);
  if (last && nowMs - last < REFRESH_COOLDOWN_SEC * 1000) {
    const retryAfterSec = Math.max(1, Math.ceil((REFRESH_COOLDOWN_SEC * 1000 - (nowMs - last)) / 1000));
    return json({ error: "cooldown", retryAfterSec, cooldownSec: REFRESH_COOLDOWN_SEC }, 429, { ...cors, "Retry-After": String(retryAfterSec) });
  }
  const requestId = "br_" + nowMs.toString(36) + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const requestedAt = new Date(nowMs).toISOString();
  await env.OTP_KV.put(REFRESH_KV, String(nowMs), { expirationTtl: REFRESH_COOLDOWN_SEC + 10 });
  const send = notifyBalanceRefresh(env, { requestId, requestedAt });
  if (ctx && ctx.waitUntil) ctx.waitUntil(send); else await send;
  return json({ ok: true, requestId, cooldownSec: REFRESH_COOLDOWN_SEC }, 200, cors);
}

// Owner + 2FA gate shared by user APIs. Returns {payload} or {response}.
async function ownerAuth(request, env, cors) {
  const a = await ownerAuthNoMfa(request, env, cors);
  if (a.response) return a;
  const blocked = await mfa.guard(request, env, a.payload, cors);
  if (blocked) return { response: blocked };
  return a;
}

// Owner Firebase session without a 2FA check (profile photo only).
async function ownerAuthNoMfa(request, env, cors) {
  const token = bearer(request);
  if (!token) return { response: json({ error: "unauthorized" }, 401, cors) };
  if (!ownerList(env).length) return { response: json({ error: "not_configured" }, 503, cors) };
  let payload;
  try { payload = await verifyFirebaseIdToken(token, env); }
  catch (err) { return { response: json({ error: (err && err.message) || "unauthorized" }, 401, cors) }; }
  if (!isOwner(env, payload)) return { response: json({ error: "forbidden" }, 403, cors) };
  return { payload };
}

async function syncAuth(request, env) {
  if (!env.DAP_SYNC_TOKEN) return false;
  const token = bearer(request);
  return !!token && token.length === env.DAP_SYNC_TOKEN.length && timingSafeEqual(token, env.DAP_SYNC_TOKEN);
}

async function rhBalance(request, env, cors) {
  const token = bearer(request);
  if (!token) return json({ error: "unauthorized" }, 401, cors);
  if (!ownerList(env).length) return json({ error: "not_configured" }, 503, cors);
  let payload;
  try {
    payload = await verifyFirebaseIdToken(token, env);
  } catch (err) {
    const code = (err && err.message) || "unauthorized";
    return json({ error: code }, 401, cors);
  }
  if (!isOwner(env, payload)) return json({ error: "forbidden" }, 403, cors);
  const blocked = await mfa.guard(request, env, payload.sub, cors);
  if (blocked) return blocked;
  const raw = await env.OTP_KV.get(RH_KV_KEY, { cacheTtl: 30 });
  if (!raw) return json({ error: "not_synced" }, 404, cors);
  return json(JSON.parse(raw), 200, cors);
}

function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function getSecuretokenJwks(env) {
  const cached = await env.OTP_KV.get("cfg:securetoken-jwks");
  if (cached) return JSON.parse(cached);
  const r = await fetch(JWKS_URL);
  if (!r.ok) throw new Error("jwks_unavailable");
  const jwks = await r.json();
  await env.OTP_KV.put("cfg:securetoken-jwks", JSON.stringify(jwks), { expirationTtl: 3600 });
  return jwks;
}

async function verifyFirebaseIdToken(token, env) {
  const projectId = env.FIREBASE_PROJECT_ID || "digitalassetpro";
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("unauthorized");
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
  } catch {
    throw new Error("unauthorized");
  }
  if (header.alg !== "RS256" || !header.kid) throw new Error("unauthorized");
  if (payload.aud !== projectId) throw new Error("unauthorized");
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error("unauthorized");
  if (!payload.sub || typeof payload.sub !== "string") throw new Error("unauthorized");
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp < now) throw new Error("unauthorized");
  if (typeof payload.iat === "number" && payload.iat > now + 60) throw new Error("unauthorized");
  if (payload.auth_time && payload.auth_time > now + 60) throw new Error("unauthorized");

  const jwks = await getSecuretokenJwks(env);
  const jwk = (jwks.keys || []).find((k) => k.kid === header.kid);
  if (!jwk) {
    await env.OTP_KV.delete("cfg:securetoken-jwks");
    throw new Error("unauthorized");
  }
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) throw new Error("unauthorized");
  return payload;
}

/* ------------------------------ custom 2FA wiring ------------------------------ */
async function twilioSend(env, phone) {
  if (!env.DAP_TWILIO_ACCOUNT_SID || !env.DAP_TWILIO_AUTH_TOKEN) return { ok: false, error: "phone_setup", status: 503 };
  const sid = await verifyServiceSid(env);
  const r = await fetch(`https://verify.twilio.com/v2/Services/${sid}/Verifications`, {
    method: "POST",
    headers: { Authorization: twilioAuth(env), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ To: phone, Channel: "sms" }),
  });
  if (!r.ok) {
    console.error("twilio mfa send", r.status, await r.text());
    return r.status === 400 ? { ok: false, error: "invalid_phone", status: 400 } : { ok: false, error: "sms_send_failed", status: 502 };
  }
  return { ok: true };
}
async function twilioCheck(env, phone, code) {
  if (!env.DAP_TWILIO_ACCOUNT_SID || !env.DAP_TWILIO_AUTH_TOKEN) return false;
  const sid = await verifyServiceSid(env);
  const r = await fetch(`https://verify.twilio.com/v2/Services/${sid}/VerificationCheck`, {
    method: "POST",
    headers: { Authorization: twilioAuth(env), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ To: phone, Code: code }),
  });
  if (!r.ok) return false;
  const d = await r.json();
  return d.status === "approved";
}
async function verifyIdTokenFromRequest(request, env) {
  const t = bearer(request);
  if (!t) throw new Error("unauthorized");
  return verifyFirebaseIdToken(t, env);
}
const mfa = createMfa({ json, verifyIdToken: verifyIdTokenFromRequest, rateLimit, sha256, pepper, twilioSend, twilioCheck, rhEmail });
export { rhEmail };
const chart = createChart({ json });
const activity = createActivity({ json });
const avatar = createAvatar({ json, rateLimit });
const wallet = createWallet({ json, rateLimit });
const approvals = createApprovals({ json, rateLimit });
const plaidRoutes = createPlaidRoutes({ json, rateLimit });
const coinbase = createCoinbase({ json, rateLimit, loadConfig: loadWalletConfig, normalizeSolAddress });
let ai;
const orders = createOrders({ json, rateLimit, onStatus: (env, o) => ai.onStatus(env, o) });
ai = createAi({ json, rateLimit, enqueue: orders.enqueue, loadOrders: orders.loadList });
