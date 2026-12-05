// Security page: Google account (link / change / remove), account info,
// and two-factor switches (SMS + authenticator app) using Firebase multiFactor.
import { watchUser, signOutUser, getAuthInstance } from "./auth.js?v=6";
import {
  listFactors, sendVerification, startTotpEnrollment, finishTotpEnrollment,
  startSmsEnrollment, finishSmsEnrollment, unenroll,
} from "./mfa.js?v=6";
import {
  googleInfo, canRemoveGoogle, methodsLabel, hasPassword, linkGoogle, finishLinkRedirect, unlinkGoogle,
  linkError, twoFactorError, isRecent, reauthWithPassword, reauthWithGoogle,
  isMfaRequired, mfaResolver, hintLabel, isPhoneHint, sendReauthSms, finishReauthMfa, normalizePhone,
} from "./account.js?v=6";

const $ = (id) => document.getElementById(id);
let user = null;
let totpSecret = null;
let smsVerificationId = null;
let busy = false;

function show(id, msg) { const b = $(id); b.textContent = msg; b.hidden = !msg; }
function clear() { show("sec-error", ""); show("sec-info", ""); }
const fail = (err, fmt = twoFactorError) => {
  if (err && err.code === "app/reauth-cancelled") return show("sec-error", fmt(err));
  show("sec-error", fmt(err));
};
const isTotp = (f) => f.factorId === "totp";
const isSms = (f) => f.factorId === "phone";

/* ------------------------------- session ------------------------------- */
watchUser((u) => {
  if (!u) { window.location.replace("signin.html"); return; }
  user = u;
  $("loading").hidden = true;
  $("app").hidden = false;
  $("user-email").textContent = u.email || "";
  render();
});

$("signout").addEventListener("click", async () => {
  try { await signOutUser(); } catch (_) {}
  window.location.replace("signin.html");
});

// Finish a Google link that fell back to a full-page redirect.
finishLinkRedirect()
  .then((u) => { if (u) { show("sec-info", "Google account linked."); if (user) render(); } })
  .catch((err) => fail(err, linkError));

/* ------------------------------- render ------------------------------- */
function render() {
  if (!user) return;
  const verified = user.emailVerified;
  $("verify-card").hidden = verified;
  document.querySelectorAll(".mfa-gated").forEach((el) => {
    el.classList.toggle("disabled", !verified);
    el.querySelectorAll("button,input").forEach((c) => (c.disabled = !verified));
  });

  // Account info + Google
  $("acct-name").textContent = user.displayName || "—";
  $("acct-email").textContent = user.email || "—";
  $("acct-methods").textContent = methodsLabel(user);
  const g = googleInfo(user);
  $("google-linked").hidden = !g;
  $("google-unlinked").hidden = !!g;
  if (g) {
    $("google-email").textContent = g.email || "(Google account — address hidden)";
    $("google-remove").disabled = !canRemoveGoogle(user);
    $("google-remove").title = canRemoveGoogle(user) ? "" : "This is your only sign-in method, so it can't be removed.";
  }

  // 2FA switches reflect what's actually enrolled
  const factors = listFactors(user);
  const sms = factors.filter(isSms);
  const totp = factors.filter(isTotp);
  const settingUpSms = !$("sms-setup").hidden;
  const settingUpTotp = !$("totp-setup").hidden;
  $("sms-toggle").checked = sms.length > 0 || settingUpSms;
  $("totp-toggle").checked = totp.length > 0 || settingUpTotp;
  $("sms-status").textContent = sms.length ? `On · ${sms[0].phoneNumber || "your phone"}` : settingUpSms ? "Setting up…" : "Off";
  $("totp-status").textContent = totp.length ? "On" : settingUpTotp ? "Setting up…" : "Off";

  const list = $("factor-list");
  list.innerHTML = "";
  if (!factors.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "No two-factor methods are on yet.";
    list.appendChild(li);
  }
  factors.forEach((f) => {
    const li = document.createElement("li");
    const label = document.createElement("span");
    const kind = isTotp(f) ? "Authenticator app" : isSms(f) ? `SMS ${f.phoneNumber || ""}`.trim() : f.factorId;
    label.textContent = `${kind} · added ${new Date(f.enrollmentTime).toLocaleDateString()}`;
    const btn = document.createElement("button");
    btn.className = "btn-ghost";
    btn.type = "button";
    btn.textContent = "Turn off";
    btn.addEventListener("click", () => turnOff(f));
    li.append(label, btn);
    list.appendChild(li);
  });
}

/* ------------------------- re-authentication ------------------------- */
// Resolves when the user has freshly signed in again; rejects (app/reauth-cancelled) if they cancel.
function reauthenticate() {
  return new Promise((resolve, reject) => {
    const dlg = $("reauth-dialog");
    const pwStep = $("reauth-pw-step"), mfaStep = $("reauth-mfa-step");
    const err = (m) => { $("reauth-error").textContent = m; $("reauth-error").hidden = !m; };
    let resolver = null, verificationId = null;
    const hasPw = hasPassword(user), hasG = !!googleInfo(user);

    const cleanup = () => { dlg.hidden = true; $("reauth-pw").value = ""; $("reauth-code").value = ""; err(""); };
    const done = () => { cleanup(); resolve(); };
    const cancel = () => { cleanup(); const e = new Error("cancelled"); e.code = "app/reauth-cancelled"; reject(e); };

    pwStep.hidden = false; mfaStep.hidden = true;
    $("reauth-pw-field").hidden = !hasPw;
    $("reauth-pw-btn").hidden = !hasPw;
    $("reauth-google-btn").hidden = !hasG;
    err("");
    dlg.hidden = false;
    (hasPw ? $("reauth-pw") : $("reauth-google-btn")).focus();

    const handle = async (fn) => {
      err("");
      try { await fn(); done(); }
      catch (e) {
        if (isMfaRequired(e)) return startMfaStep(e);
        err(e.code === "auth/wrong-password" || e.code === "auth/invalid-credential"
          ? "Incorrect password." : e.code === "auth/popup-closed-by-user" ? "Google window closed." : twoFactorError(e));
      }
    };
    const startMfaStep = (e) => {
      try { resolver = mfaResolver(e); } catch (x) { return err(twoFactorError(x)); }
      pwStep.hidden = true; mfaStep.hidden = false;
      const sel = $("reauth-factor");
      sel.innerHTML = "";
      resolver.hints.forEach((h, i) => { const o = document.createElement("option"); o.value = i; o.textContent = hintLabel(h); sel.appendChild(o); });
      const sync = () => { verificationId = null; $("reauth-sms-btn").hidden = !isPhoneHint(resolver.hints[Number(sel.value)]); };
      sel.onchange = sync; sync();
      $("reauth-code").focus();
    };

    $("reauth-pw-btn").onclick = () => handle(() => reauthWithPassword(user, $("reauth-pw").value));
    $("reauth-pw").onkeydown = (ev) => { if (ev.key === "Enter") $("reauth-pw-btn").click(); };
    $("reauth-google-btn").onclick = () => handle(() => reauthWithGoogle(user));
    $("reauth-sms-btn").onclick = async () => {
      err("");
      try { verificationId = await sendReauthSms(resolver, resolver.hints[Number($("reauth-factor").value)], "recaptcha-container"); err(""); $("reauth-sub").textContent = "Code sent. Enter it below."; }
      catch (e) { err(twoFactorError(e)); }
    };
    $("reauth-code-btn").onclick = async () => {
      const code = $("reauth-code").value.trim();
      if (!/^\d{6}$/.test(code)) return err("Enter the 6-digit code.");
      const hint = resolver.hints[Number($("reauth-factor").value)];
      if (isPhoneHint(hint) && !verificationId) return err("Tap “Text me a code” first.");
      try { await finishReauthMfa(resolver, hint, code, verificationId); done(); }
      catch (e) { err(twoFactorError(e)); }
    };
    $("reauth-cancel").onclick = (ev) => { ev.preventDefault(); cancel(); };
  });
}

// Run a sensitive action with a fresh sign-in: re-auth up front (for 2FA enrollment,
// whose session is tied to the sign-in) if the last sign-in is old, and again if Firebase still answers requires-recent-login.
async function sensitive(op, upfront = false) {
  if (upfront && !(await isRecent(user))) await reauthenticate();
  try { return await op(); }
  catch (err) {
    if (err && err.code === "auth/requires-recent-login") { await reauthenticate(); return op(); }
    throw err;
  }
}

async function guarded(fn, fmt) {
  if (busy) return;
  busy = true;
  try { await fn(); } catch (err) { fail(err, fmt); } finally { busy = false; }
}

/* ------------------------- Google link / change / remove ------------------------- */
$("google-link").addEventListener("click", () => guarded(async () => {
  clear();
  await sensitive(() => linkGoogle(user));
  await user.reload();
  show("sec-info", "Google account linked.");
  render();
}, linkError));

$("google-remove").addEventListener("click", () => guarded(async () => {
  clear();
  const g = googleInfo(user);
  if (!g) return;
  if (!canRemoveGoogle(user)) throw Object.assign(new Error("last"), { code: "app/last-sign-in-method" });
  if (!confirm(`Remove ${g.email || "this Google account"} from your account? You can still sign in with your email and password.`)) return;
  await sensitive(() => unlinkGoogle(user));
  await user.reload();
  show("sec-info", "Google account removed.");
  render();
}, linkError));

$("google-change").addEventListener("click", () => guarded(async () => {
  clear();
  const g = googleInfo(user);
  if (!g) return;
  if (!canRemoveGoogle(user)) throw Object.assign(new Error("last"), { code: "app/last-sign-in-method" });
  if (!confirm(`A Google address can't be edited directly. Changing it will unlink ${g.email || "your Google account"} and then ask you to choose a different Google account. Continue?`)) return;
  await sensitive(() => unlinkGoogle(user));
  await user.reload();
  render();
  try {
    await linkGoogle(user);
    await user.reload();
    show("sec-info", `Google account changed to ${googleInfo(user)?.email || "your new account"}.`);
  } catch (err) {
    // The old link is already gone; say so plainly.
    show("sec-error", `${linkError(err)} Your previous Google account was unlinked; use “Link Google account” to link one.`);
  }
  render();
}, linkError));

/* ------------------------- email verification ------------------------- */
$("send-verify").addEventListener("click", async () => {
  clear();
  try {
    await sendVerification(user);
    show("sec-info", `Verification email sent to ${user.email}. Click the link, then press “I've verified, check again”.`);
  } catch (err) { fail(err); }
});
$("recheck-verify").addEventListener("click", async () => {
  clear();
  await user.reload();
  if (user.emailVerified) {
    await user.getIdToken(true);
    show("sec-info", "Email verified. You can now turn on two-factor.");
  } else {
    show("sec-error", "Still not verified. Check your inbox (and spam) for the link.");
  }
  render();
});

/* ------------------------- turning methods off ------------------------- */
async function turnOff(f) {
  clear();
  if (!confirm(`Turn off ${isTotp(f) ? "authenticator app" : "text message"} two-factor?`)) return render();
  await guarded(async () => {
    await sensitive(() => unenroll(user, f));
    await user.reload();
    show("sec-info", "Two-factor method turned off.");
  });
  render();
}

function closeTotpSetup() {
  totpSecret = null;
  $("totp-setup").hidden = true;
  $("totp-qr").innerHTML = "";
  $("totp-key").textContent = "";
  $("totp-code").value = "";
}
function closeSmsSetup() {
  smsVerificationId = null;
  $("sms-setup").hidden = true;
  $("sms-verify-box").hidden = true;
  $("sms-code").value = "";
}

/* ------------------------------- TOTP switch ------------------------------- */
$("totp-toggle").addEventListener("change", async (e) => {
  clear();
  const on = e.target.checked;
  const enrolled = listFactors(user).filter(isTotp);
  if (!on) {
    if (enrolled.length) { return turnOff(enrolled[0]); }
    closeTotpSetup(); return render();
  }
  if (enrolled.length) return render();
  await guarded(async () => {
    try {
      const { secret, qrUrl, key } = await sensitive(() => startTotpEnrollment(user), true);
      totpSecret = secret;
      const qr = window.qrcode(0, "M");
      qr.addData(qrUrl);
      qr.make();
      $("totp-qr").innerHTML = qr.createSvgTag({ cellSize: 5, margin: 3, scalable: true });
      $("totp-key").textContent = key;
      $("totp-setup").hidden = false;
      $("totp-code").focus();
    } catch (err) { closeTotpSetup(); throw err; }
  });
  render();
});
$("totp-cancel").addEventListener("click", () => { clear(); closeTotpSetup(); render(); });
$("totp-verify").addEventListener("click", () => guarded(async () => {
  clear();
  const code = $("totp-code").value.trim();
  if (!/^\d{6}$/.test(code)) return show("sec-error", "Enter the 6-digit code from your app.");
  if (!totpSecret) return show("sec-error", "Start again: flip the switch off and on.");
  await sensitive(() => finishTotpEnrollment(user, totpSecret, code));
  await user.reload();
  closeTotpSetup();
  show("sec-info", "Authenticator app is on. You'll be asked for a code when you sign in.");
  render();
}).then(render));

/* ------------------------------- SMS switch ------------------------------- */
$("sms-toggle").addEventListener("change", async (e) => {
  clear();
  const on = e.target.checked;
  const enrolled = listFactors(user).filter(isSms);
  if (!on) {
    if (enrolled.length) return turnOff(enrolled[0]);
    closeSmsSetup(); return render();
  }
  if (enrolled.length) return render();
  $("sms-setup").hidden = false;
  if (!$("sms-phone").value && user.phoneNumber) $("sms-phone").value = user.phoneNumber;
  $("sms-phone").focus();
  render();
});
$("sms-cancel").addEventListener("click", () => { clear(); closeSmsSetup(); render(); });
$("sms-send").addEventListener("click", () => guarded(async () => {
  clear();
  const phone = normalizePhone($("sms-phone").value);
  if (!phone) return show("sec-error", "Enter your mobile number, e.g. +15551234567 (10-digit US numbers get +1 automatically).");
  $("sms-phone").value = phone;
  smsVerificationId = await sensitive(() => startSmsEnrollment(user, phone, "recaptcha-container"), true);
  $("sms-verify-box").hidden = false;
  show("sec-info", `Code sent to ${phone}. Enter it below.`);
  $("sms-code").focus();
}));
$("sms-verify").addEventListener("click", () => guarded(async () => {
  clear();
  const code = $("sms-code").value.trim();
  if (!/^\d{6}$/.test(code)) return show("sec-error", "Enter the 6-digit code.");
  if (!smsVerificationId) return show("sec-error", "Tap “Text me a code” first.");
  await sensitive(() => finishSmsEnrollment(user, smsVerificationId, code, "Phone"));
  await user.reload();
  closeSmsSetup();
  show("sec-info", "Text-message two-factor is on.");
}).then(render));
