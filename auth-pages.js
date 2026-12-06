// Logic for signin.html and signup.html
import { isConfigured, watchUser, signIn, signInWithCustom, signOutUser, resetPassword, friendlyError, signInWithGoogle, finishRedirectSignIn } from "./auth.js?v=35";
import { mfaApi, getStatus, mfaMessage, passkeySupported, passkeySecondFactor, passkeyLogin, passkeyError, deviceLabel, trustLabel } from "./twofa.js?v=35";

const form = document.getElementById("auth-form");
const mode = form.dataset.mode; // "signin" | "signup"
const errorBox = document.getElementById("form-error");
const infoBox = document.getElementById("form-info");
const submitBtn = document.getElementById("submit-btn");
const configBanner = document.getElementById("config-banner");

function show(box, msg) {
  box.textContent = msg;
  box.hidden = !msg;
}
function setBusy(busy) {
  submitBtn.disabled = busy;
  submitBtn.dataset.label = submitBtn.dataset.label || submitBtn.textContent;
  submitBtn.textContent = busy ? "Please wait…" : submitBtn.dataset.label;
}

const googleBtn = document.getElementById("google-btn");

/* ----------------------- two-factor code step (custom, dap-otp Worker) ----------------------- */
const params = new URLSearchParams(location.search);
const NEXT = (() => {
  const n = params.get("next") || "dashboard.html";
  return /^(dashboard|security)\.html(#[\w-]*)?$/.test(n) ? n : "dashboard.html";
})();

const mfaBox = document.createElement("div");
mfaBox.id = "mfa-step";
mfaBox.hidden = true;
mfaBox.innerHTML = `
  <h2 class="mfa-title">Two-factor verification</h2>
  <p class="sub" id="mfa-who"></p>
  <div class="field"><label for="mfa-method">Verify with</label><select id="mfa-method"></select></div>
  <button id="mfa-send" class="btn-google" type="button" hidden>Text me a code</button>
  <div class="field" style="margin-top:12px"><label for="mfa-code" id="mfa-code-label">6-digit code</label><input id="mfa-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="12" autocapitalize="none" spellcheck="false" /></div>
  <button id="mfa-verify" class="btn-primary" type="button">Verify &amp; continue</button>
  <label class="remember"><input id="mfa-remember" type="checkbox" checked /> Remember this device for 30 days</label>
  <div class="auth-links"><a id="mfa-cancel" href="#">Cancel and sign out</a></div>`;
form.after(mfaBox);
const $m = (id) => document.getElementById(id);
let mfaUser = null;
let routing = false;

function syncMethod() {
  const m = $m("mfa-method").value;
  $m("mfa-send").hidden = m !== "sms";
  const code = $m("mfa-code");
  code.value = "";
  code.closest(".field").hidden = m === "passkey";
  $m("mfa-verify").textContent = m === "passkey" ? "Use passkey" : "Verify & continue";
  if (m === "recovery") {
    $m("mfa-code-label").textContent = "Recovery code (like abcd-efgh)";
    code.inputMode = "text"; code.autocomplete = "off";
  } else {
    $m("mfa-code-label").textContent = m === "sms" ? "6-digit code from the text" : "6-digit code from your authenticator app";
    code.inputMode = "numeric"; code.autocomplete = "one-time-code";
  }
}

function showCodeStep(user, st) {
  mfaUser = user;
  form.hidden = true;
  mfaBox.hidden = false;
  const sel = $m("mfa-method");
  sel.innerHTML = "";
  const add = (v, t) => { const o = document.createElement("option"); o.value = v; o.textContent = t; sel.appendChild(o); };
  if (st.passkey && st.passkey.enabled && passkeySupported()) add("passkey", "Passkey (fingerprint / face / security key)");
  if (st.totp && st.totp.enabled) add("totp", "Authenticator app");
  if (st.sms && st.sms.enabled) add("sms", `Text message to ${st.sms.phone || "your phone"}`);
  add("recovery", `Recovery code (${st.recoveryLeft || 0} left)`);
  sel.onchange = syncMethod;
  syncMethod();
  $m("mfa-who").textContent = `Signed in as ${user.email || "your account"}. Enter your second factor to continue.`;
  show(infoBox, "");
  $m("mfa-code").focus();
}

// After any Firebase sign-in: ask for the second factor if the account has 2FA on.
async function afterSignIn(user) {
  if (!user || routing) return;
  routing = true;
  const r = await getStatus(user);
  if (!r.ok) {
    routing = false;
    if (r.data.error === "unauthorized") { await signOutUser().catch(() => {}); return show(errorBox, mfaMessage("unauthorized")); }
    return show(errorBox, "Couldn't check two-factor status: " + mfaMessage(r.data.error) + " Reload to try again.");
  }
  if (!r.data.enabled || r.data.satisfied) {
    window.location.replace(NEXT);
    return;
  }
  showCodeStep(user, r.data);
}

$m("mfa-send").addEventListener("click", async () => {
  show(errorBox, "");
  const btn = $m("mfa-send");
  btn.disabled = true;
  const r = await mfaApi(mfaUser, "/mfa/challenge/send");
  btn.disabled = false;
  if (!r.ok) return show(errorBox, mfaMessage(r.data.error));
  show(infoBox, `Code sent to ${r.data.phone || "your phone"}.`);
  $m("mfa-code").focus();
});

$m("mfa-verify").addEventListener("click", async () => {
  show(errorBox, "");
  const method = $m("mfa-method").value;
  if (method === "passkey") {
    const btn = $m("mfa-verify");
    btn.disabled = true;
    try { await passkeySecondFactor(mfaUser, { remember: $m("mfa-remember").checked, deviceLabel: trustLabel() }); window.location.replace(NEXT); }
    catch (err) { show(errorBox, passkeyError(err)); }
    finally { btn.disabled = false; }
    return;
  }
  const code = $m("mfa-code").value.trim();
  if (method !== "recovery" && !/^\d{6}$/.test(code)) return show(errorBox, "Enter the 6-digit code.");
  if (method === "recovery" && code.replace(/[^a-z0-9]/gi, "").length !== 8) return show(errorBox, "Enter one of your 8-character recovery codes.");
  const btn = $m("mfa-verify");
  btn.disabled = true;
  const r = await mfaApi(mfaUser, "/mfa/verify", { method, code, remember: $m("mfa-remember").checked, deviceLabel: trustLabel() });
  btn.disabled = false;
  if (!r.ok) return show(errorBox, mfaMessage(r.data.error));
  if (method === "recovery") show(infoBox, `Recovery code used. ${r.data.recoveryLeft} left.`);
  window.location.replace(NEXT);
});
$m("mfa-code").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $m("mfa-verify").click(); } });

$m("mfa-cancel").addEventListener("click", async (e) => {
  e.preventDefault();
  await signOutUser().catch(() => {});
  window.location.replace("signin.html");
});

function handleAuthError(err) {
  let msg = friendlyError(err);
  if (msg.startsWith("Something went wrong")) msg += ` (${(err && (err.code || err.message)) || "unknown"})`;
  show(errorBox, msg);
}

if (!isConfigured) {
  configBanner.hidden = false;
  submitBtn.disabled = true;
  if (googleBtn) googleBtn.disabled = true;
}

// Finish a Google sign-in that fell back to redirect.
finishRedirectSignIn()
  .then((user) => { if (user) afterSignIn(user); })
  .catch(handleAuthError);

if (googleBtn) {
  googleBtn.addEventListener("click", async () => {
    show(errorBox, "");
    show(infoBox, "");
    googleBtn.disabled = true;
    try {
      const user = await signInWithGoogle();
      if (user) await afterSignIn(user);
    } catch (err) {
      handleAuthError(err);
      googleBtn.disabled = false;
    }
  });
}

/* ----------------------- passwordless passkey sign-in ----------------------- */
const passkeyBtn = document.getElementById("passkey-btn");
let conditionalAbort = null;
async function completePasskeyLogin(data) {
  const user = await signInWithCustom(data.customToken); // 2FA session token already stored
  await afterSignIn(user);
}
if (passkeyBtn && mode === "signin" && isConfigured && passkeySupported()) {
  passkeyBtn.hidden = false;
  passkeyBtn.addEventListener("click", async () => {
    show(errorBox, ""); show(infoBox, "");
    if (conditionalAbort) { conditionalAbort.abort(); conditionalAbort = null; }
    passkeyBtn.disabled = true;
    try { await completePasskeyLogin(await passkeyLogin()); }
    catch (err) { show(errorBox, passkeyError(err)); }
    finally { passkeyBtn.disabled = false; }
  });
  // Conditional UI: passkeys offered in the email field's autofill, where supported.
  (async () => {
    try {
      if (!(window.PublicKeyCredential.isConditionalMediationAvailable && await PublicKeyCredential.isConditionalMediationAvailable())) return;
      conditionalAbort = new AbortController();
      const data = await passkeyLogin({ conditional: true, signal: conditionalAbort.signal });
      conditionalAbort = null;
      await completePasskeyLogin(data);
    } catch (err) {
      // Background request: only speak up if a passkey was actually used and failed.
      if (err && err.name === "AbortError") return;
      const c = String((err && err.code) || "");
      if (["passkey_invalid", "custom_token_failed", "passkey_login_setup"].includes(c) || c.startsWith("auth/")) show(errorBox, passkeyError(err));
    }
  })();
}

// Already signed in? Ask for the second factor if needed, then continue.
watchUser((user) => {
  if (user) afterSignIn(user);
});

// Sign-in form only. Sign-up is handled by signup.js (server-verified email + phone).
if (mode === "signin") form.addEventListener("submit", async (e) => {
  e.preventDefault();
  show(errorBox, "");
  show(infoBox, "");
  // Read straight from the DOM at submit time (password-manager autofill may not fire input events).
  const email = document.getElementById("email").value.trim();
  const password = document.getElementById("password").value;
  if (!email || !password) { show(errorBox, "Enter your email and password."); return; }

  setBusy(true);
  try {
    const user = await signIn(email, password);
    await afterSignIn(user);
    setBusy(false);
  } catch (err) {
    handleAuthError(err);
    setBusy(false);
  }
});

// Autofill can set values without an 'input' event; clear stale errors on either event.
["input", "change"].forEach((ev) => form.addEventListener(ev, () => show(errorBox, "")));

const forgot = document.getElementById("forgot-link");
if (forgot) {
  forgot.addEventListener("click", async (e) => {
    e.preventDefault();
    show(errorBox, "");
    show(infoBox, "");
    const email = document.getElementById("email").value.trim();
    if (!email) return show(errorBox, "Enter your email above first, then click “Forgot password?”.");
    try {
      await resetPassword(email);
    } catch (err) {
      // Don't reveal whether an account exists; only surface setup/network problems.
      if (["app/not-configured", "auth/invalid-email", "auth/network-request-failed", "auth/too-many-requests"].includes(err.code)) {
        return show(errorBox, friendlyError(err));
      }
    }
    show(infoBox, "If an account exists for that email, a reset link is on its way.");
  });
}

// Tell the page the sign-in script loaded and attached its handlers.
window.__authReady = true;
