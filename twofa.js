// Client for DigitalAssetPro's custom two-factor authentication (dap-otp Worker).
// Runs after Firebase sign-in; a verified 2FA session token lives in sessionStorage.
export const API = "https://dap-otp.brad-g-hansen.workers.dev";
const KEY = (uid) => "dap_mfa:" + uid;
const DEV_KEY = (uid) => "dap_device:" + uid;

export function getMfaToken(uid) {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY(uid)) || "null");
    if (v && v.token && v.exp * 1000 > Date.now()) return v.token;
  } catch (_) {}
  sessionStorage.removeItem(KEY(uid));
  return "";
}
export function storeMfaToken(uid, token, exp) {
  if (token) sessionStorage.setItem(KEY(uid), JSON.stringify({ token, exp }));
}
export function clearMfaTokens() {
  Object.keys(sessionStorage).filter((k) => k.startsWith("dap_mfa:")).forEach((k) => sessionStorage.removeItem(k));
}

// 30-day trusted-device token. Lives in localStorage so it survives sign-out and new tabs.
export function getDeviceToken(uid) {
  try {
    const v = JSON.parse(localStorage.getItem(DEV_KEY(uid)) || "null");
    if (v && v.token && v.exp * 1000 > Date.now()) return v.token;
  } catch (_) {}
  try { localStorage.removeItem(DEV_KEY(uid)); } catch (_) {}
  return "";
}
export function storeDeviceToken(uid, token, exp, id) {
  if (token) localStorage.setItem(DEV_KEY(uid), JSON.stringify({ token, exp, id }));
}
export function clearDeviceToken(uid) {
  try { localStorage.removeItem(DEV_KEY(uid)); } catch (_) {}
}

export function mfaHeaders(uid, idToken) {
  const headers = { Authorization: "Bearer " + idToken, "Content-Type": "application/json" };
  const t = getMfaToken(uid);
  if (t) headers["X-DAP-MFA"] = t;
  const d = getDeviceToken(uid);
  if (d) headers["X-DAP-DEVICE"] = d;
  return headers;
}

// Calls a /mfa/* endpoint. Resolves {ok, status, data}; never throws for HTTP errors.
export async function mfaApi(user, path, body) {
  const headers = mfaHeaders(user.uid, await user.getIdToken());
  let r;
  try {
    r = await fetch(API + path, { method: "POST", headers, body: JSON.stringify(body || {}) });
  } catch (_) {
    return { ok: false, status: 0, data: { error: "network" } };
  }
  let data = {};
  try { data = await r.json(); } catch (_) {}
  if (data && data.token) storeMfaToken(user.uid, data.token, data.exp);
  if (data && data.deviceToken) storeDeviceToken(user.uid, data.deviceToken, data.deviceExp, data.deviceId);
  return { ok: r.ok, status: r.status, data };
}

export const getStatus = (user) => mfaApi(user, "/mfa/status");

// Loop guard: allow one redirect to the code step per 20 seconds.
export function bounceAllowed() {
  const last = Number(sessionStorage.getItem("dap_mfa_bounce") || 0);
  if (Date.now() - last < 20000) return false;
  sessionStorage.setItem("dap_mfa_bounce", String(Date.now()));
  return true;
}

// For protected pages: resolves true if the page may show, otherwise redirects to the code step.
export async function requireSecondFactor(user, next) {
  const r = await getStatus(user);
  if (!r.ok) {
    const e = new Error("status"); e.code = r.data.error || "network"; throw e;
  }
  if (r.data.enabled && !r.data.satisfied) {
    if (!bounceAllowed()) { const e = new Error("loop"); e.code = "mfa_loop"; throw e; }
    window.location.replace("signin.html?mfa=1&next=" + encodeURIComponent(next));
    return false;
  }
  return r.data;
}

export function mfaMessage(code) {
  switch (code) {
    case "invalid_code": return "That code isn't right. Check it and try again.";
    case "setup_expired": return "That setup expired. Start again.";
    case "too_many_attempts": return "Too many tries. Wait 15 minutes and try again.";
    case "rate_limited": return "Too many codes sent. Wait a while and try again.";
    case "invalid_phone": return "That phone number doesn't look right. Use a format like +15551234567.";
    case "sms_send_failed": return "We couldn't send the text message. Try again in a minute.";
    case "phone_setup": return "Text messages aren't set up on the server yet.";
    case "mfa_required": return "Verify with your two-factor code first.";
    case "fresh_required": return "Enter a current code to confirm.";
    case "already_enabled": return "That method is already on.";
    case "sms_not_enabled": return "Text-message 2FA isn't on for this account.";
    case "mfa_setup": return "Two-factor isn't configured on the server yet.";
    case "unauthorized": return "Your session expired. Sign in again.";
    case "passkey_invalid": return "That passkey couldn't be verified. Try again, or use another method.";
    case "passkey_exists": return "That passkey is already on your account.";
    case "passkey_not_enabled": return "No passkeys are set up for this account.";
    case "too_many_passkeys": return "You can have up to 10 passkeys. Remove one first.";
    case "passkey_login_setup": return "Passkey sign-in isn't configured on the server yet.";
    case "custom_token_failed": return "The server couldn't finish passkey sign-in. Use your password instead.";
    case "network": return "Network problem. Check your connection and try again.";
    default: return "Something went wrong" + (code ? ` (${code})` : "") + ". Try again.";
  }
}

/* ------------------------------ passkeys (WebAuthn) ------------------------------ */
const b64uToBuf = (s) => {
  s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;
};
const bufToB64u = (buf) => {
  const b = new Uint8Array(buf); let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
};
export const passkeySupported = () => !!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.create);

function credToJSON(c) {
  const r = c.response;
  const out = { id: c.id, rawId: bufToB64u(c.rawId), type: c.type, response: { clientDataJSON: bufToB64u(r.clientDataJSON) } };
  if (r.attestationObject) out.response.attestationObject = bufToB64u(r.attestationObject);
  if (r.authenticatorData) out.response.authenticatorData = bufToB64u(r.authenticatorData);
  if (r.signature) out.response.signature = bufToB64u(r.signature);
  if (r.userHandle) out.response.userHandle = bufToB64u(r.userHandle);
  return out;
}
function getOptions(o) {
  return {
    challenge: b64uToBuf(o.challenge), rpId: o.rpId, timeout: o.timeout, userVerification: o.userVerification,
    allowCredentials: (o.allowCredentials || []).map((c) => ({ type: "public-key", id: b64uToBuf(c.id) })),
  };
}
// Friendly message for WebAuthn browser errors.
export function passkeyError(err) {
  const n = err && err.name;
  if (n === "NotAllowedError" || n === "AbortError") return "Passkey request was cancelled or timed out.";
  if (n === "InvalidStateError") return "This device already has a passkey for your account.";
  if (n === "SecurityError") return "Passkeys only work on https://digitalassetpro.io.";
  if (n === "NotSupportedError") return "This browser or device doesn't support passkeys.";
  return mfaMessage(String((err && (typeof err.code === "string" ? err.code : (err.name || err.message))) || ""));
}
export function deviceLabel(ua = (typeof navigator !== "undefined" && navigator.userAgent) || "") {
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? "Android phone" : "Android tablet";
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Windows/i.test(ua)) return "Windows laptop";
  if (/Macintosh/i.test(ua)) return "Mac";
  if (/CrOS/i.test(ua)) return "Chromebook";
  if (/Linux/i.test(ua)) return "Linux computer";
  return "This browser";
}
function browserName(ua) {
  if (/Edg\//.test(ua)) return "Edge";
  if (/OPR\/|Opera/i.test(ua)) return "Opera";
  if (/Firefox\//.test(ua) || /FxiOS\//.test(ua)) return "Firefox";
  if (/Chrome\//.test(ua) || /CriOS\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  return "";
}
export function trustLabel(ua = (typeof navigator !== "undefined" && navigator.userAgent) || "") {
  const device = deviceLabel(ua);
  const browser = browserName(ua);
  return browser ? device + " · " + browser : device;
}

// Only one WebAuthn request may be pending; cancel the background autofill one before a new request.
let pendingConditional = null;
export function abortPendingPasskey() {
  if (pendingConditional) { try { pendingConditional.abort(); } catch (_) {} pendingConditional = null; }
}
const settle = () => new Promise((r) => setTimeout(r, 50));

// Add a passkey to the signed-in account. Resolves the /verify response data.
export async function addPasskey(user, label) {
  const o = await mfaApi(user, "/mfa/passkey/register/options");
  if (!o.ok) throw Object.assign(new Error(o.data.error), { code: o.data.error });
  const opt = o.data;
  abortPendingPasskey(); await settle();
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: b64uToBuf(opt.challenge), rp: opt.rp,
      user: { id: b64uToBuf(opt.user.id), name: opt.user.name, displayName: opt.user.displayName },
      pubKeyCredParams: opt.pubKeyCredParams, authenticatorSelection: opt.authenticatorSelection,
      excludeCredentials: (opt.excludeCredentials || []).map((c) => ({ type: "public-key", id: b64uToBuf(c.id) })),
      attestation: opt.attestation, timeout: opt.timeout,
    },
  });
  const v = await mfaApi(user, "/mfa/passkey/register/verify", { credential: credToJSON(cred), label: label || deviceLabel() });
  if (!v.ok) throw Object.assign(new Error(v.data.error), { code: v.data.error });
  return v.data;
}

// Passkey as the second step for an already signed-in Firebase user. Stores the 2FA session token.
export async function passkeySecondFactor(user, extra = {}) {
  const o = await mfaApi(user, "/mfa/passkey/auth/options");
  if (!o.ok) throw Object.assign(new Error(o.data.error), { code: o.data.error });
  abortPendingPasskey(); await settle();
  const cred = await navigator.credentials.get({ publicKey: getOptions(o.data) });
  const v = await mfaApi(user, "/mfa/passkey/auth/verify", { credential: credToJSON(cred), remember: extra.remember !== false, deviceLabel: extra.deviceLabel || trustLabel() });
  if (!v.ok) throw Object.assign(new Error(v.data.error), { code: v.data.error });
  return v.data;
}

// Passwordless: discoverable passkey -> {customToken, uid}; stores the 2FA session token.
export async function passkeyLogin({ conditional = false, signal } = {}) {
  let r;
  try {
    r = await fetch(API + "/passkey/login/options", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  } catch (_) { throw Object.assign(new Error("network"), { code: "network" }); }
  const opt = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(opt.error), { code: opt.error });
  if (conditional) {
    abortPendingPasskey();
    pendingConditional = new AbortController();
    if (signal) signal.addEventListener("abort", () => abortPendingPasskey());
  } else { abortPendingPasskey(); await settle(); }
  const req = { publicKey: getOptions(opt), signal: conditional ? pendingConditional.signal : signal };
  if (conditional) req.mediation = "conditional";
  const cred = await navigator.credentials.get(req);
  let v;
  try {
    v = await fetch(API + "/passkey/login/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential: credToJSON(cred), remember: true, deviceLabel: trustLabel() }) });
  } catch (_) { throw Object.assign(new Error("network"), { code: "network" }); }
  const data = await v.json().catch(() => ({}));
  if (!v.ok) throw Object.assign(new Error(data.error), { code: data.error });
  storeMfaToken(data.uid, data.token, data.exp);
  if (data.deviceToken) storeDeviceToken(data.uid, data.deviceToken, data.deviceExp, data.deviceId);
  return data;
}
