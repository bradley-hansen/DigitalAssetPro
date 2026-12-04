// dap-otp: sign-up verification backend for DigitalAssetPro.io (Cloudflare Worker)
//
// Flow (all steps required, in order):
//   POST /otp/send       {email}                 -> emails a 6-digit code (Resend)
//   POST /otp/verify     {email, code}           -> marks email verified (30 min)
//   POST /phone/send     {email, phone}          -> texts a code (Twilio Verify)
//   POST /phone/verify   {email, phone, code}    -> marks phone verified (30 min)
//   POST /account/create {email, phone, password, name?} -> creates the Firebase user
//
// Secrets: DAP_RESEND_API_KEY, DAP_TWILIO_ACCOUNT_SID, DAP_TWILIO_AUTH_TOKEN, optional DAP_OTP_PEPPER,
//          optional DAP_TWILIO_VERIFY_SID, optional DAP_FIREBASE_SERVICE_ACCOUNT (JSON).
// DAP_TWILIO_ACCOUNT_SID may be a Twilio API Key SID (SK...) with DAP_TWILIO_AUTH_TOKEN as the key secret.
// Verify v2 URLs do not include an Account SID, so an AC... SID is not required here.
// Vars:    FIREBASE_API_KEY, FIREBASE_PROJECT_ID, FROM_EMAIL
// KV:      OTP_KV

const ALLOWED_ORIGINS = ["https://digitalassetpro.io", "https://www.digitalassetpro.io"];
const OTP_TTL = 600;          // 10 minutes
const VERIFIED_TTL = 1800;    // 30 minutes to finish sign-up after verifying
const MAX_ATTEMPTS = 5;

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, phone: !!(env.DAP_TWILIO_ACCOUNT_SID && env.DAP_TWILIO_AUTH_TOKEN), email: !!env.DAP_RESEND_API_KEY, admin: !!env.DAP_FIREBASE_SERVICE_ACCOUNT }, 200, cors);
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
  const h = { "Access-Control-Allow-Methods": "POST, GET, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400", "Vary": "Origin" };
  if (ALLOWED_ORIGINS.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...cors } });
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
