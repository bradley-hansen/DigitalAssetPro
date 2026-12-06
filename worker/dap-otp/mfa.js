// Custom two-factor authentication for DigitalAssetPro (runs on the dap-otp Worker).
// Firebase stays on the free Spark plan; this layer runs AFTER Firebase sign-in.
//
// Every endpoint needs  Authorization: Bearer <Firebase ID token>.
// A verified 2FA session is sent back as  X-DAP-MFA: <token>  (HMAC, ~12h, bound to uid).
//
//   GET/POST /mfa/status                      -> {enabled, sms:{enabled,phone}, totp:{enabled}, recoveryLeft, session}
//   POST /mfa/totp/setup                      -> {otpauth, secret}   (pending 10 min until verified)
//   POST /mfa/totp/enable   {code}            -> {ok, token, recoveryCodes?}
//   POST /mfa/totp/disable  {code?}           (fresh code or an MFA session < 15 min old)
//   POST /mfa/sms/send      {phone?}          -> texts a code (defaults to the account's phone)
//   POST /mfa/sms/enable    {code}            -> {ok, token, recoveryCodes?}
//   POST /mfa/sms/disable   {code?}
//   POST /mfa/challenge/send                  -> texts a sign-in code to the enrolled phone
//   POST /mfa/verify        {method, code, remember?} -> {ok, token, exp, deviceToken?}
//   POST /mfa/device/forget {id}   /mfa/device/forget-all
//   POST /mfa/passkey/register/options|verify  (add a passkey; first method returns recovery codes)
//   POST /mfa/passkey/auth/options|verify      (passkey as the second step -> {token, exp})
//   POST /mfa/passkey/rename {id, label}, /mfa/passkey/delete {id, method?, code?}
// Public (no ID token):
//   POST /passkey/login/options               -> discoverable-credential request options
//   POST /passkey/login/verify {credential}   -> {customToken, token, exp} (passkey + user verification = both factors)
//
// KV: mfa:<uid> (settings; TOTP secret AES-GCM encrypted), mfa:tp:<uid> (pending TOTP),
//     mfa:sp:<uid> (pending SMS phone), mfa:last:<uid> (last TOTP step, anti-replay), rl:* (rate limits).

import { RP_ID, RP_NAME, b64u as pkB64u, b64uDec as pkB64uDec, randomChallenge, verifyRegistration, verifyAssertion, mintCustomToken } from "./passkey.js";

const SESSION_TTL = 12 * 3600;
const DEVICE_TTL = 30 * 24 * 3600;
const MAX_DEVICES = 10;
const FRESH_SEC = 15 * 60;
const PENDING_TTL = 600;
const enc = new TextEncoder();
const dec = new TextDecoder();

/* ------------------------------ encoding ------------------------------ */
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Encode(bytes) {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s) {
  const clean = String(s).toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, value = 0; const out = [];
  for (const c of clean) {
    value = (value << 5) | B32.indexOf(c); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
function b64uDec(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));

/* ------------------------------ TOTP (RFC 6238, SHA-1, 6 digits, 30 s) ------------------------------ */
export async function hotp(secretBytes, counter) {
  const key = await crypto.subtle.importKey("raw", secretBytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) { msg[i] = c & 255; c = Math.floor(c / 256); }
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const o = h[h.length - 1] & 15;
  const bin = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(bin % 1000000).padStart(6, "0");
}
// Returns the matching time step (for replay protection) or -1.
export async function totpMatch(secretBytes, code, nowMs = Date.now(), window = 1) {
  if (!/^\d{6}$/.test(code)) return -1;
  const step = Math.floor(nowMs / 1000 / 30);
  for (let d = -window; d <= window; d++) {
    if (timingSafeEq(await hotp(secretBytes, step + d), code)) return step + d;
  }
  return -1;
}
function timingSafeEq(a, b) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/* ------------------------------ keys ------------------------------ */
// Master key name + value: a dedicated DAP_MFA_KEY secret if present, else DAP_OTP_PEPPER, else DAP_SYNC_TOKEN.
function masterKeys(env) {
  const out = {};
  if (env.DAP_MFA_KEY) out.mfa = env.DAP_MFA_KEY;
  if (env.DAP_OTP_PEPPER) out.pep = env.DAP_OTP_PEPPER;
  if (env.DAP_SYNC_TOKEN) out.sync = env.DAP_SYNC_TOKEN;
  return out;
}
function primaryKeyName(env) {
  const k = masterKeys(env);
  return k.mfa ? "mfa" : k.pep ? "pep" : k.sync ? "sync" : null;
}
async function derive(env, name, info, usage) {
  const master = masterKeys(env)[name];
  if (!master) throw new Error("mfa_key_missing");
  const base = await crypto.subtle.importKey("raw", enc.encode(master), "HKDF", false, ["deriveKey"]);
  const alg = usage === "aes" ? { name: "AES-GCM", length: 256 } : { name: "HMAC", hash: "SHA-256", length: 256 };
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("dap-mfa-v1"), info: enc.encode(info) },
    base, alg, false, usage === "aes" ? ["encrypt", "decrypt"] : ["sign", "verify"],
  );
}
export async function encryptSecret(env, uid, plain) {
  const k = primaryKeyName(env);
  if (!k) throw new Error("mfa_key_missing");
  const key = await derive(env, k, "totp-secret", "aes");
  const iv = rand(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(uid) }, key, enc.encode(plain)));
  return { k, iv: b64u(iv), ct: b64u(ct) };
}
export async function decryptSecret(env, uid, box) {
  const key = await derive(env, box.k, "totp-secret", "aes");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64uDec(box.iv), additionalData: enc.encode(uid) }, key, b64uDec(box.ct));
  return dec.decode(pt);
}

/* ------------------------------ MFA session token ------------------------------ */
// token = b64u(JSON{v,uid,iat,exp,k}) + "." + b64u(HMAC)
export async function signSession(env, uid, nowSec = Math.floor(Date.now() / 1000)) {
  const k = primaryKeyName(env);
  if (!k) throw new Error("mfa_key_missing");
  const body = b64u(enc.encode(JSON.stringify({ v: 1, uid, iat: nowSec, exp: nowSec + SESSION_TTL, k })));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derive(env, k, "mfa-session", "hmac"), enc.encode(body)));
  return { token: `${body}.${b64u(sig)}`, exp: nowSec + SESSION_TTL };
}
export async function readSession(env, uid, token, nowSec = Math.floor(Date.now() / 1000)) {
  if (!token || typeof token !== "string" || token.length > 800) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  let p;
  try { p = JSON.parse(dec.decode(b64uDec(body))); } catch { return null; }
  if (!p || (p.v !== 1 && p.v !== 2) || p.uid !== uid || typeof p.exp !== "number" || p.exp < nowSec || !masterKeys(env)[p.k]) return null;
  if (p.typ && p.typ !== "sess") return null;
  let ok = false;
  try { ok = await crypto.subtle.verify("HMAC", await derive(env, p.k, "mfa-session", "hmac"), b64uDec(sig), enc.encode(body)); } catch { return null; }
  return ok ? p : null;
}

export async function signDevice(env, uid, did, nowSec = Math.floor(Date.now() / 1000)) {
  const k = primaryKeyName(env);
  if (!k) throw new Error("mfa_key_missing");
  const body = b64u(enc.encode(JSON.stringify({ v: 2, typ: "dev", uid, did, iat: nowSec, exp: nowSec + DEVICE_TTL, k })));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derive(env, k, "mfa-device", "hmac"), enc.encode(body)));
  return { deviceToken: `${body}.${b64u(sig)}`, deviceExp: nowSec + DEVICE_TTL, deviceId: did };
}
export async function readDeviceToken(env, uid, token, nowSec = Math.floor(Date.now() / 1000)) {
  if (!token || typeof token !== "string" || token.length > 800) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  let p;
  try { p = JSON.parse(dec.decode(b64uDec(body))); } catch { return null; }
  if (!p || p.v !== 2 || p.typ !== "dev" || p.uid !== uid || !p.did || typeof p.exp !== "number" || p.exp < nowSec || !masterKeys(env)[p.k]) return null;
  let ok = false;
  try { ok = await crypto.subtle.verify("HMAC", await derive(env, p.k, "mfa-device", "hmac"), b64uDec(sig), enc.encode(body)); } catch { return null; }
  return ok ? p : null;
}

// Verified from the Firebase ID token only (never from a client field).
export function googleSatisfies(claims) {
  const fb = claims && claims.firebase || {};
  if (fb.sign_in_provider !== "google.com") return false;
  const ids = fb.identities && fb.identities["google.com"];
  return !ids || (Array.isArray(ids) && ids.length > 0);
}
export function passkeySatisfies(claims) {
  const fb = claims && claims.firebase || {};
  return fb.sign_in_provider === "custom" && claims.dap_passkey === true;
}

/* ------------------------------ handler ------------------------------ */
export function createMfa(deps) {
  const { json, verifyIdToken, rateLimit, sha256, pepper, twilioSend, twilioCheck, rhEmail } = deps;

  const load = async (env, uid) => JSON.parse((await env.OTP_KV.get("mfa:" + uid)) || "null") || {};
  const save = (env, uid, s) => env.OTP_KV.put("mfa:" + uid, JSON.stringify(s));
  const anyOn = (s) => !!((s.sms && s.sms.enabled) || (s.totp && s.totp.enabled) || (s.passkeys && s.passkeys.length));
  const pkPublic = (s) => (s.passkeys || []).map((c) => ({ id: c.id, label: c.label, created: c.created, lastUsed: c.lastUsed || null, synced: !!c.backedUp }));
  const cleanLabel = (l) => String(l || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 60) || "This browser";
  const credIn = (c) => {
    if (!c || typeof c !== "object" || !c.response || typeof c.id !== "string" || c.id.length > 1400) throw new Error("bad_credential");
    return c;
  };
  const assertionOpts = (challenge, creds, uv) => ({
    challenge, rpId: RP_ID, timeout: 120000, userVerification: uv,
    allowCredentials: creds.map((c) => ({ type: "public-key", id: c.id })),
  });
  async function finishAssertion(env, uid, s, cred, c, challenge, requireUV) {
    const r = await verifyAssertion({
      clientDataJSON: c.response.clientDataJSON, authenticatorData: c.response.authenticatorData,
      signature: c.response.signature, challenge, cred, requireUV,
    });
    cred.signCount = r.signCount;
    cred.lastUsed = new Date().toISOString();
    await save(env, uid, s);
    return r;
  }
  const mask = (p) => (p ? "••• " + String(p).slice(-4) : "");
  const mfaHeader = (req) => req.headers.get("X-DAP-MFA") || "";
  const deviceHeader = (req) => req.headers.get("X-DAP-DEVICE") || "";
  const devicesPublic = (s, currentId) => (s.devices || []).map((d) => ({
    id: d.id, label: d.label, created: d.created, lastUsed: d.lastUsed || null, current: d.id === currentId,
  }));

  async function resolveDevice(env, uid, s, token, nowSec) {
    const p = await readDeviceToken(env, uid, token, nowSec);
    if (!p) return null;
    if (!(s.devices || []).some((d) => d.id === p.did)) return null;
    return p;
  }

  async function assess(request, env, uid, s, claims, nowSec = Math.floor(Date.now() / 1000)) {
    const session = await readSession(env, uid, mfaHeader(request), nowSec);
    const device = await resolveDevice(env, uid, s, deviceHeader(request), nowSec);
    // Passwordless passkey (custom token with dap_passkey) counts as both factors.
    // Google or password sign-in does not, unless this device is already trusted or a 2FA session is present.
    const viaPasskey = passkeySatisfies(claims);
    const satisfied = !anyOn(s) || !!session || !!device || viaPasskey;
    const authTime = Number(claims && claims.auth_time);
    const recentPasskey = viaPasskey && Number.isFinite(authTime) && nowSec - authTime <= FRESH_SEC;
    const fresh = !!(session && nowSec - session.iat <= FRESH_SEC) || recentPasskey;
    let via = "none";
    if (!anyOn(s)) via = "off";
    else if (viaPasskey) via = "passkey";
    else if (session) via = "session";
    else if (device) via = "device";
    return { session, device, viaPasskey, satisfied, fresh, via };
  }

  async function issueDevice(env, uid, s, label, existing) {
    let did;
    if (existing && (s.devices || []).some((d) => d.id === existing.did)) {
      did = existing.did;
      const d = s.devices.find((x) => x.id === did);
      d.lastUsed = new Date().toISOString();
      if (label) d.label = cleanLabel(label);
    } else {
      did = b64u(rand(16));
      s.devices = s.devices || [];
      while (s.devices.length >= MAX_DEVICES) s.devices.shift();
      s.devices.push({ id: did, label: cleanLabel(label), created: new Date().toISOString(), lastUsed: new Date().toISOString() });
    }
    await save(env, uid, s);
    return signDevice(env, uid, did);
  }

  async function maybeRemember(env, uid, s, body, request, claims) {
    if (body && body.remember === false) return {};
    const nowSec = Math.floor(Date.now() / 1000);
    const existing = await resolveDevice(env, uid, s, deviceHeader(request), nowSec);
    return issueDevice(env, uid, s, body && body.deviceLabel, existing);
  }

  async function recoveryHash(env, uid, code) {
    return sha256(`${await pepper(env)}|rc|${uid}|${String(code).toLowerCase().replace(/[^a-z0-9]/g, "")}`);
  }
  async function newRecoveryCodes(env, uid) {
    const codes = [];
    for (let i = 0; i < 8; i++) {
      const raw = base32Encode(rand(5)).toLowerCase().slice(0, 8);
      codes.push(raw.slice(0, 4) + "-" + raw.slice(4));
    }
    const hashes = await Promise.all(codes.map((c) => recoveryHash(env, uid, c)));
    return { codes, hashes };
  }

  // Check a code against an enrolled factor. Returns true/false; consumes recovery codes and TOTP steps.
  async function checkCode(env, uid, s, method, code) {
    code = String(code || "").trim();
    if (method === "totp") {
      if (!(s.totp && s.totp.enabled)) return false;
      const secret = base32Decode(await decryptSecret(env, uid, s.totp.box));
      const step = await totpMatch(secret, code.replace(/\s/g, ""));
      if (step < 0) return false;
      const last = parseInt((await env.OTP_KV.get("mfa:last:" + uid)) || "-1", 10);
      if (step <= last) return false; // replay
      await env.OTP_KV.put("mfa:last:" + uid, String(step), { expirationTtl: 300 });
      return true;
    }
    if (method === "sms") {
      if (!(s.sms && s.sms.enabled) || !/^\d{4,10}$/.test(code)) return false;
      return twilioCheck(env, s.sms.phone, code);
    }
    if (method === "recovery") {
      const h = await recoveryHash(env, uid, code);
      const list = s.recovery || [];
      const i = list.indexOf(h);
      if (i < 0) return false;
      list.splice(i, 1);
      s.recovery = list;
      await save(env, uid, s);
      return true;
    }
    return false;
  }

  async function finishEnable(env, uid, s, cors) {
    let recoveryCodes;
    if (!s.recovery || !s.recovery.length) {
      const r = await newRecoveryCodes(env, uid);
      s.recovery = r.hashes;
      recoveryCodes = r.codes;
    }
    await save(env, uid, s);
    const sess = await signSession(env, uid);
    return json({ ok: true, ...sess, recoveryCodes }, 200, cors);
  }

  async function handle(request, path, env, cors) {
    let claims;
    try { claims = await verifyIdToken(request, env); } catch { return json({ error: "unauthorized" }, 401, cors); }
    const uid = claims.sub;
    let body = {};
    if (request.method === "POST") { try { body = await request.json(); } catch { body = {}; } }
    const s = await load(env, uid);
    const a = await assess(request, env, uid, s, claims);
    const { session, device, fresh } = a;
    // Adding a method while 2FA is on needs a satisfied check (session, trusted device, or passkey sign-in).
    const needSession = () => anyOn(s) && !a.satisfied;

    switch (path) {
      case "/mfa/status":
        return json({
          enabled: anyOn(s),
          satisfied: a.satisfied,
          via: a.via,
          sms: { enabled: !!(s.sms && s.sms.enabled), phone: mask(s.sms && s.sms.phone) },
          totp: { enabled: !!(s.totp && s.totp.enabled) },
          passkey: { enabled: !!(s.passkeys && s.passkeys.length), list: pkPublic(s) },
          recoveryLeft: (s.recovery || []).length,
          session: session ? { valid: true, exp: session.exp, fresh: !!fresh } : { valid: false },
          fresh: !!fresh,
          devices: devicesPublic(s, device && device.did),
          defaultPhone: mask(claims.phone_number || ""),
        }, 200, cors);

      case "/mfa/totp/setup": {
        if (needSession()) return json({ error: "mfa_required" }, 401, cors);
        if (s.totp && s.totp.enabled) return json({ error: "already_enabled" }, 409, cors);
        if (!(await rateLimit(env, "mfa-setup:" + uid, 10, 3600))) return json({ error: "rate_limited" }, 429, cors);
        const secret = base32Encode(rand(20));
        await env.OTP_KV.put("mfa:tp:" + uid, JSON.stringify(await encryptSecret(env, uid, secret)), { expirationTtl: PENDING_TTL });
        const label = encodeURIComponent(`DigitalAssetPro:${claims.email || uid}`);
        const otpauth = `otpauth://totp/${label}?secret=${secret}&issuer=DigitalAssetPro&algorithm=SHA1&digits=6&period=30`;
        return json({ otpauth, secret }, 200, cors);
      }
      case "/mfa/totp/enable": {
        if (needSession()) return json({ error: "mfa_required" }, 401, cors);
        if (!(await rateLimit(env, "mfa-try:" + uid, 10, 900))) return json({ error: "too_many_attempts" }, 429, cors);
        const raw = await env.OTP_KV.get("mfa:tp:" + uid);
        if (!raw) return json({ error: "setup_expired" }, 400, cors);
        const box = JSON.parse(raw);
        const secret = base32Decode(await decryptSecret(env, uid, box));
        const step = await totpMatch(secret, String(body.code || "").replace(/\s/g, ""));
        if (step < 0) return json({ error: "invalid_code" }, 400, cors);
        await env.OTP_KV.put("mfa:last:" + uid, String(step), { expirationTtl: 300 });
        await env.OTP_KV.delete("mfa:tp:" + uid);
        s.totp = { enabled: true, box, since: new Date().toISOString() };
        return finishEnable(env, uid, s, cors);
      }
      case "/mfa/sms/send": {
        if (needSession()) return json({ error: "mfa_required" }, 401, cors);
        if (s.sms && s.sms.enabled) return json({ error: "already_enabled" }, 409, cors);
        const phone = String(body.phone || claims.phone_number || "").replace(/[\s().-]/g, "");
        const p = /^\d{10}$/.test(phone) ? "+1" + phone : phone;
        if (!/^\+[1-9]\d{7,14}$/.test(p)) return json({ error: "invalid_phone" }, 400, cors);
        if (!(await rateLimit(env, "mfa-sms:" + uid, 5, 3600))) return json({ error: "rate_limited" }, 429, cors);
        const r = await twilioSend(env, p);
        if (!r.ok) return json({ error: r.error }, r.status, cors);
        await env.OTP_KV.put("mfa:sp:" + uid, p, { expirationTtl: PENDING_TTL });
        return json({ ok: true, phone: mask(p) }, 200, cors);
      }
      case "/mfa/sms/enable": {
        if (needSession()) return json({ error: "mfa_required" }, 401, cors);
        if (!(await rateLimit(env, "mfa-try:" + uid, 10, 900))) return json({ error: "too_many_attempts" }, 429, cors);
        const phone = await env.OTP_KV.get("mfa:sp:" + uid);
        if (!phone) return json({ error: "setup_expired" }, 400, cors);
        const code = String(body.code || "").trim();
        if (!/^\d{4,10}$/.test(code) || !(await twilioCheck(env, phone, code))) return json({ error: "invalid_code" }, 400, cors);
        await env.OTP_KV.delete("mfa:sp:" + uid);
        s.sms = { enabled: true, phone, since: new Date().toISOString() };
        return finishEnable(env, uid, s, cors);
      }
      case "/mfa/totp/disable":
      case "/mfa/sms/disable": {
        const which = path.includes("totp") ? "totp" : "sms";
        if (!(s[which] && s[which].enabled)) return json({ ok: true, enabled: anyOn(s) }, 200, cors);
        if (!fresh) {
          if (!body.code) return json({ error: "fresh_required" }, 401, cors);
          if (!(await rateLimit(env, "mfa-try:" + uid, 10, 900))) return json({ error: "too_many_attempts" }, 429, cors);
          const method = body.method || which;
          if (!(await checkCode(env, uid, s, method, body.code))) return json({ error: "invalid_code" }, 400, cors);
        }
        delete s[which];
        if (!anyOn(s)) delete s.recovery;
        await save(env, uid, s);
        // A code just proved it's the user: hand back a fresh 2FA session for follow-up changes.
        const sess = !fresh && anyOn(s) ? await signSession(env, uid) : {};
        return json({ ok: true, enabled: anyOn(s), ...sess }, 200, cors);
      }
      case "/mfa/challenge/send": {
        if (!(s.sms && s.sms.enabled)) return json({ error: "sms_not_enabled" }, 400, cors);
        if (!(await rateLimit(env, "mfa-sms:" + uid, 5, 3600))) return json({ error: "rate_limited" }, 429, cors);
        const r = await twilioSend(env, s.sms.phone);
        if (!r.ok) return json({ error: r.error }, r.status, cors);
        return json({ ok: true, phone: mask(s.sms.phone) }, 200, cors);
      }
      case "/mfa/verify": {
        if (!anyOn(s)) return json({ error: "mfa_not_enabled" }, 400, cors);
        if (!(await rateLimit(env, "mfa-try:" + uid, 10, 900))) return json({ error: "too_many_attempts" }, 429, cors);
        const method = String(body.method || "");
        if (!(await checkCode(env, uid, s, method, body.code))) return json({ error: "invalid_code" }, 400, cors);
        const sess = await signSession(env, uid);
        const dev = await maybeRemember(env, uid, s, body, request, claims);
        return json({ ok: true, ...sess, ...dev, recoveryLeft: (s.recovery || []).length }, 200, cors);
      }
      case "/mfa/passkey/register/options": {
        if (needSession()) return json({ error: "mfa_required" }, 401, cors);
        if ((s.passkeys || []).length >= 10) return json({ error: "too_many_passkeys" }, 400, cors);
        if (!(await rateLimit(env, "pk-reg:" + uid, 20, 3600))) return json({ error: "rate_limited" }, 429, cors);
        const challenge = randomChallenge();
        await env.OTP_KV.put("pkc:reg:" + uid, challenge, { expirationTtl: 300 });
        return json({
          challenge,
          rp: { id: RP_ID, name: RP_NAME },
          user: { id: pkB64u(enc.encode(uid)), name: claims.email || uid, displayName: claims.name || claims.email || "DigitalAssetPro user" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
          authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
          excludeCredentials: (s.passkeys || []).map((c) => ({ type: "public-key", id: c.id })),
          attestation: "none",
          timeout: 120000,
        }, 200, cors);
      }
      case "/mfa/passkey/register/verify": {
        if (needSession()) return json({ error: "mfa_required" }, 401, cors);
        const challenge = await env.OTP_KV.get("pkc:reg:" + uid);
        if (!challenge) return json({ error: "setup_expired" }, 400, cors);
        await env.OTP_KV.delete("pkc:reg:" + uid);
        let rec;
        try {
          const c = credIn(body.credential);
          rec = await verifyRegistration({ clientDataJSON: c.response.clientDataJSON, attestationObject: c.response.attestationObject, challenge });
          if (rec.id !== c.id) throw new Error("id_mismatch");
        } catch (e) {
          console.error("passkey register", e && e.message);
          return json({ error: "passkey_invalid", detail: String(e && e.message) }, 400, cors);
        }
        if ((s.passkeys || []).some((c) => c.id === rec.id) || (await env.OTP_KV.get("pkid:" + rec.id))) return json({ error: "passkey_exists" }, 409, cors);
        s.passkeys = s.passkeys || [];
        s.passkeys.push({ ...rec, label: cleanLabel(body.label), created: new Date().toISOString() });
        await env.OTP_KV.put("pkid:" + rec.id, uid);
        return finishEnable(env, uid, s, cors);
      }
      case "/mfa/passkey/auth/options": {
        if (!(s.passkeys && s.passkeys.length)) return json({ error: "passkey_not_enabled" }, 400, cors);
        if (!(await rateLimit(env, "pk-auth:" + uid, 30, 900))) return json({ error: "rate_limited" }, 429, cors);
        const challenge = randomChallenge();
        await env.OTP_KV.put("pkc:auth:" + uid, challenge, { expirationTtl: 300 });
        return json(assertionOpts(challenge, s.passkeys, "preferred"), 200, cors);
      }
      case "/mfa/passkey/auth/verify": {
        if (!(await rateLimit(env, "mfa-try:" + uid, 10, 900))) return json({ error: "too_many_attempts" }, 429, cors);
        const challenge = await env.OTP_KV.get("pkc:auth:" + uid);
        if (!challenge) return json({ error: "setup_expired" }, 400, cors);
        await env.OTP_KV.delete("pkc:auth:" + uid);
        try {
          const c = credIn(body.credential);
          const cred = (s.passkeys || []).find((x) => x.id === c.id);
          if (!cred) throw new Error("unknown_credential");
          await finishAssertion(env, uid, s, cred, c, challenge, false);
        } catch (e) {
          console.error("passkey auth", e && e.message);
          return json({ error: "passkey_invalid", detail: String(e && e.message) }, 400, cors);
        }
        const sess = await signSession(env, uid);
        const dev = await maybeRemember(env, uid, s, body, request, claims);
        return json({ ok: true, ...sess, ...dev, recoveryLeft: (s.recovery || []).length }, 200, cors);
      }
      case "/mfa/passkey/rename": {
        if (!session) return json({ error: "mfa_required" }, 401, cors);
        const cred = (s.passkeys || []).find((x) => x.id === body.id);
        if (!cred) return json({ error: "not_found" }, 404, cors);
        cred.label = cleanLabel(body.label);
        await save(env, uid, s);
        return json({ ok: true, list: pkPublic(s) }, 200, cors);
      }
      case "/mfa/passkey/delete": {
        const idx = (s.passkeys || []).findIndex((x) => x.id === body.id);
        if (idx < 0) return json({ ok: true, enabled: anyOn(s) }, 200, cors);
        if (!fresh) {
          if (!body.code) return json({ error: "fresh_required" }, 401, cors);
          if (!(await rateLimit(env, "mfa-try:" + uid, 10, 900))) return json({ error: "too_many_attempts" }, 429, cors);
          if (!(await checkCode(env, uid, s, String(body.method || ""), body.code))) return json({ error: "invalid_code" }, 400, cors);
        }
        const [gone] = s.passkeys.splice(idx, 1);
        if (!s.passkeys.length) delete s.passkeys;
        await env.OTP_KV.delete("pkid:" + gone.id);
        if (!anyOn(s)) delete s.recovery;
        await save(env, uid, s);
        const sess = !fresh && anyOn(s) ? await signSession(env, uid) : {};
        return json({ ok: true, enabled: anyOn(s), ...sess }, 200, cors);
      }
      case "/mfa/device/forget": {
        if (!a.satisfied) return json({ error: "mfa_required" }, 401, cors);
        const id = String(body.id || "");
        s.devices = (s.devices || []).filter((d) => d.id !== id);
        if (!s.devices.length) delete s.devices;
        await save(env, uid, s);
        return json({ ok: true, devices: devicesPublic(s, device && device.did !== id ? device.did : null) }, 200, cors);
      }
      case "/mfa/device/forget-all": {
        if (!a.satisfied) return json({ error: "mfa_required" }, 401, cors);
        delete s.devices;
        await save(env, uid, s);
        return json({ ok: true, devices: [] }, 200, cors);
      }
      default:
        return json({ error: "not_found" }, 404, cors);
    }
  }

  // Passwordless sign-in with a discoverable passkey (no Firebase ID token yet).
  async function handlePublic(request, path, env, cors, ip) {
    let body = {};
    try { body = await request.json(); } catch { body = {}; }
    if (path === "/passkey/login/options") {
      if (!(await rateLimit(env, "pk-login-o:" + ip, 60, 3600))) return json({ error: "rate_limited" }, 429, cors);
      const challenge = randomChallenge();
      await env.OTP_KV.put("pkc:login:" + challenge, "1", { expirationTtl: 300 });
      return json({ challenge, rpId: RP_ID, timeout: 120000, userVerification: "required", allowCredentials: [] }, 200, cors);
    }
    if (path === "/passkey/login/verify") {
      if (!(await rateLimit(env, "pk-login-v:" + ip, 30, 3600))) return json({ error: "too_many_attempts" }, 429, cors);
      if (!env.DAP_FIREBASE_SERVICE_ACCOUNT) return json({ error: "passkey_login_setup" }, 503, cors);
      let uid, s, cred, c;
      try {
        c = credIn(body.credential);
        const cd = JSON.parse(dec.decode(pkB64uDec(c.response.clientDataJSON)));
        const challenge = String(cd.challenge || "");
        if (!challenge || !(await env.OTP_KV.get("pkc:login:" + challenge))) throw new Error("challenge_expired");
        await env.OTP_KV.delete("pkc:login:" + challenge);
        uid = await env.OTP_KV.get("pkid:" + c.id);
        if (!uid) throw new Error("unknown_credential");
        if (c.response.userHandle && dec.decode(pkB64uDec(c.response.userHandle)) !== uid) throw new Error("user_handle");
        s = await load(env, uid);
        cred = (s.passkeys || []).find((x) => x.id === c.id);
        if (!cred) throw new Error("unknown_credential");
        await finishAssertion(env, uid, s, cred, c, challenge, true);
      } catch (e) {
        console.error("passkey login", e && e.message);
        return json({ error: "passkey_invalid", detail: String(e && e.message) }, 400, cors);
      }
      let customToken;
      try { customToken = await mintCustomToken(env.DAP_FIREBASE_SERVICE_ACCOUNT, uid); }
      catch (e) { console.error("custom token", e && e.message); return json({ error: "custom_token_failed" }, 500, cors); }
      const sess = await signSession(env, uid);
      const dev = await maybeRemember(env, uid, s, body, request, { firebase: { sign_in_provider: "custom" }, dap_passkey: true, sub: uid });
      return json({ ok: true, customToken, uid, ...sess, ...dev }, 200, cors);
    }
    return json({ error: "not_found" }, 404, cors);
  }

  // Server-side enforcement for other APIs: returns null if OK, or an error Response.
  // claimsOrUid: full Firebase ID token claims (preferred) or a uid string (tests).
  async function guard(request, env, claimsOrUid, cors) {
    const claims = typeof claimsOrUid === "string" ? { sub: claimsOrUid } : (claimsOrUid || {});
    const uid = claims.sub;
    const s = await load(env, uid);
    if (!anyOn(s)) return null;
    const a = await assess(request, env, uid, s, claims);
    if (a.satisfied) return null;
    return json({ error: "mfa_required" }, 401, cors);
  }

  // Step-up for money-security changes (allowlist, transfer protection). Returns {ok:true, sess?} or {response}.
  // Needs 2FA to be on; passes with a 2FA session / passkey sign-in < 15 min old, or a current code in body.code (+ body.method).
  async function requireFresh(request, env, claims, body, cors) {
    const uid = claims.sub;
    const s = await load(env, uid);
    if (!anyOn(s)) return { response: json({ error: "mfa_not_enabled" }, 403, cors) };
    const a = await assess(request, env, uid, s, claims);
    if (a.fresh) return { ok: true };
    if (!body || !body.code) return { response: json({ error: "fresh_required" }, 401, cors) };
    if (!(await rateLimit(env, "mfa-try:" + uid, 10, 900))) return { response: json({ error: "too_many_attempts" }, 429, cors) };
    const method = ["totp", "sms", "recovery"].includes(body.method) ? body.method : "totp";
    if (!(await checkCode(env, uid, s, method, body.code))) return { response: json({ error: "invalid_code" }, 400, cors) };
    return { ok: true, sess: await signSession(env, uid) };
  }

  // Per-action approval: ALWAYS needs a current code (never satisfied by an existing session). The code goes straight to the owner
  // (authenticator app, or the SMS Twilio sends to the enrolled phone); the bot has no route that can read or mint it.
  async function requireCode(request, env, claims, body, cors) {
    const uid = claims.sub;
    const s = await load(env, uid);
    if (!anyOn(s)) return { response: json({ error: "mfa_not_enabled" }, 403, cors) };
    if (!body || !body.code) return { response: json({ error: "code_required" }, 401, cors) };
    if (!(await rateLimit(env, "mfa-try:" + uid, 10, 900))) return { response: json({ error: "too_many_attempts" }, 429, cors) };
    const method = ["totp", "sms", "recovery"].includes(body.method) ? body.method : "totp";
    if (!(await checkCode(env, uid, s, method, body.code))) return { response: json({ error: "invalid_code" }, 400, cors) };
    return { ok: true, method, sess: await signSession(env, uid) };
  }

  // ---- Robinhood MCP deposit addresses: THREE codes, all server-checked: authenticator (TOTP), SMS to the enrolled phone, and an
  // emailed code to the owner's verified email. Nothing else satisfies it (no session, passkey, trusted device or recovery code).
  // A factor whose provider/enrollment is missing refuses with <factor>_not_configured and the 48h hold stays the only path.
  // Never returns the phone or email unmasked.
  const smsConfigured = (env, s) => !!(env.DAP_TWILIO_ACCOUNT_SID && env.DAP_TWILIO_AUTH_TOKEN && s.sms && s.sms.enabled && /^\+[1-9]\d{7,14}$/.test(String(s.sms.phone || "")));
  const emailMask = (env, claims) => (rhEmail ? rhEmail.configured(env, claims) : "");
  async function rhStatus(env, claims) {
    const s = await load(env, claims.sub);
    return { smsReady: smsConfigured(env, s), totpReady: !!(s.totp && s.totp.enabled), emailReady: !!emailMask(env, claims), phone: s.sms && s.sms.enabled ? mask(s.sms.phone) : "", email: emailMask(env, claims) };
  }
  async function rhFactorsReady(env, claims, cors) {
    const s = await load(env, claims.sub);
    if (!(s.totp && s.totp.enabled)) return { response: json({ error: "totp_not_configured" }, 503, cors) };
    if (!smsConfigured(env, s)) return { response: json({ error: "sms_not_configured" }, 503, cors) };
    if (!emailMask(env, claims)) return { response: json({ error: "email_not_configured" }, 503, cors) };
    return { s };
  }
  // which = "sms" | "email". Rate limits: 5/hour and 10/day per channel.
  async function sendRobinhoodCode(env, claims, which, cors) {
    const uid = claims.sub;
    const f = await rhFactorsReady(env, claims, cors);
    if (f.response) return f.response;
    if (!(await rateLimit(env, `rh-${which}:${uid}`, 5, 3600))) return json({ error: "rate_limited", scope: "hour" }, 429, cors);
    if (!(await rateLimit(env, `rh-${which}-day:${uid}`, 10, 86400))) return json({ error: "rate_limited", scope: "day" }, 429, cors);
    if (which === "sms") {
      const r = await twilioSend(env, f.s.sms.phone);
      if (!r.ok) return json({ error: r.error }, r.status, cors);
      return json({ ok: true, phone: mask(f.s.sms.phone) }, 200, cors);
    }
    const r = await rhEmail.send(env, claims);
    if (!r.ok) return json({ error: r.error }, r.status, cors);
    return json({ ok: true, email: r.email }, 200, cors);
  }
  // Needs body.totpCode, body.smsCode and body.emailCode. Order: email (check only), authenticator, SMS, then spend the email code,
  // so a typo in one code doesn't burn the others.
  async function requireAllFactors(env, claims, body, cors) {
    const uid = claims.sub;
    const f = await rhFactorsReady(env, claims, cors);
    if (f.response) return { response: f.response };
    const clean = (v) => String(v || "").replace(/\s/g, "");
    const totpCode = clean(body && body.totpCode), smsCode = clean(body && body.smsCode), emailCode = clean(body && body.emailCode);
    if (!totpCode || !smsCode || !emailCode) return { response: json({ error: "all_codes_required" }, 401, cors) };
    if (!(await rateLimit(env, "rh-try:" + uid, 10, 900))) return { response: json({ error: "too_many_attempts" }, 429, cors) };
    const em = await rhEmail.check(env, claims, emailCode, false);
    if (!em.ok) return { response: json({ error: em.error }, em.error === "too_many_attempts" ? 429 : 400, cors) };
    if (!(await checkCode(env, uid, f.s, "totp", totpCode))) return { response: json({ error: "invalid_totp_code" }, 400, cors) };
    if (!(await checkCode(env, uid, f.s, "sms", smsCode))) return { response: json({ error: "invalid_sms_code" }, 400, cors) };
    const spent = await rhEmail.check(env, claims, emailCode, true);
    if (!spent.ok) return { response: json({ error: spent.error }, 400, cors) };
    return { ok: true, sess: await signSession(env, uid) };
  }

  return { handle, handlePublic, guard, requireFresh, requireCode, rhStatus, sendRobinhoodCode, requireAllFactors };
}
