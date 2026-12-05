// Logic for signin.html and signup.html
import { getResolver, factorLabel, isPhone, sendSignInSms, resolveSignIn, mfaError } from "./mfa.js?v=6";
import { isConfigured, watchUser, signIn, resetPassword, friendlyError, signInWithGoogle, finishRedirectSignIn } from "./auth.js?v=6";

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

/* ----------------------- two-factor sign-in step ----------------------- */
const mfaBox = document.createElement("div");
mfaBox.id = "mfa-step";
mfaBox.hidden = true;
mfaBox.innerHTML = `
  <h2 class="mfa-title">Two-factor verification</h2>
  <div class="field"><label for="mfa-factor">Verify with</label><select id="mfa-factor"></select></div>
  <button id="mfa-send" class="btn-google" type="button" hidden>Text me a code</button>
  <div class="field" style="margin-top:12px"><label for="mfa-code">6-digit code</label><input id="mfa-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" /></div>
  <button id="mfa-verify" class="btn-primary" type="button">Verify &amp; sign in</button>
  <div class="auth-links"><a id="mfa-cancel" href="signin.html">Cancel</a></div>
  <div id="recaptcha-container"></div>`;
form.after(mfaBox);

let resolver = null, verificationId = null;
const $m = (id) => document.getElementById(id);
const currentHint = () => resolver.hints[Number($m("mfa-factor").value)];

function startMfa(err) {
  try {
    resolver = getResolver(err);
  } catch (e) {
    return show(errorBox, mfaError(e));
  }
  form.hidden = true;
  mfaBox.hidden = false;
  const sel = $m("mfa-factor");
  sel.innerHTML = "";
  resolver.hints.forEach((h, i) => {
    const o = document.createElement("option");
    o.value = String(i);
    o.textContent = factorLabel(h);
    sel.appendChild(o);
  });
  const sync = () => {
    verificationId = null;
    $m("mfa-send").hidden = !isPhone(currentHint());
  };
  sel.onchange = sync;
  sync();
  show(infoBox, "Enter the code from your authenticator app or text message.");
  $m("mfa-code").focus();
}

$m("mfa-send").addEventListener("click", async () => {
  show(errorBox, "");
  try {
    verificationId = await sendSignInSms(resolver, currentHint(), "recaptcha-container");
    show(infoBox, "Code sent. Enter it below.");
  } catch (err) {
    show(errorBox, mfaError(err));
  }
});

$m("mfa-verify").addEventListener("click", async () => {
  show(errorBox, "");
  const code = $m("mfa-code").value.trim();
  if (!/^\d{6}$/.test(code)) return show(errorBox, "Enter the 6-digit code.");
  const hint = currentHint();
  if (isPhone(hint) && !verificationId) return show(errorBox, "Tap “Text me a code” first.");
  try {
    await resolveSignIn(resolver, hint, code, verificationId);
    window.location.replace("dashboard.html");
  } catch (err) {
    show(errorBox, mfaError(err));
  }
});

function handleAuthError(err) {
  if (err && err.code === "auth/multi-factor-auth-required") return startMfa(err);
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
  .then((user) => { if (user) window.location.replace("dashboard.html"); })
  .catch(handleAuthError);

if (googleBtn) {
  googleBtn.addEventListener("click", async () => {
    show(errorBox, "");
    show(infoBox, "");
    googleBtn.disabled = true;
    try {
      const user = await signInWithGoogle();
      if (user) window.location.replace("dashboard.html");
    } catch (err) {
      handleAuthError(err);
      googleBtn.disabled = false;
    }
  });
}

// Already signed in? Go straight to the dashboard.
watchUser((user) => {
  if (user) window.location.replace("dashboard.html");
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
    await signIn(email, password);
    window.location.replace("dashboard.html");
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
