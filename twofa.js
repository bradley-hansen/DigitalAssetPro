// Client for DigitalAssetPro's custom two-factor authentication (dap-otp Worker).
// Runs after Firebase sign-in; a verified 2FA session token lives in sessionStorage.
export const API = "https://dap-otp.brad-g-hansen.workers.dev";
const KEY = (uid) => "dap_mfa:" + uid;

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

// Calls a /mfa/* endpoint. Resolves {ok, status, data}; never throws for HTTP errors.
export async function mfaApi(user, path, body) {
  const headers = { Authorization: "Bearer " + (await user.getIdToken()), "Content-Type": "application/json" };
  const t = getMfaToken(user.uid);
  if (t) headers["X-DAP-MFA"] = t;
  let r;
  try {
    r = await fetch(API + path, { method: "POST", headers, body: JSON.stringify(body || {}) });
  } catch (_) {
    return { ok: false, status: 0, data: { error: "network" } };
  }
  let data = {};
  try { data = await r.json(); } catch (_) {}
  if (data && data.token) storeMfaToken(user.uid, data.token, data.exp);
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
  if (r.data.enabled && !(r.data.session && r.data.session.valid)) {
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
    case "network": return "Network problem. Check your connection and try again.";
    default: return "Something went wrong" + (code ? ` (${code})` : "") + ". Try again.";
  }
}
