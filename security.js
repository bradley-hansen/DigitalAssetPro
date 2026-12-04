// Security page: email verification + two-factor enrollment (TOTP and SMS).
import { watchUser, signOutUser } from "./auth.js";
import {
  listFactors, sendVerification, startTotpEnrollment, finishTotpEnrollment,
  startSmsEnrollment, finishSmsEnrollment, unenroll, mfaError,
} from "./mfa.js";

const $ = (id) => document.getElementById(id);
let user = null;
let totpSecret = null;
let smsVerificationId = null;

function show(id, msg) { const b = $(id); b.textContent = msg; b.hidden = !msg; }
function clear() { show("sec-error", ""); show("sec-info", ""); }
const fail = (err) => show("sec-error", mfaError(err));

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

function render() {
  const verified = user.emailVerified;
  $("verify-card").hidden = verified;
  document.querySelectorAll(".mfa-gated").forEach((el) => {
    el.classList.toggle("disabled", !verified);
    el.querySelectorAll("button,input").forEach((c) => (c.disabled = !verified));
  });

  const list = $("factor-list");
  list.innerHTML = "";
  const factors = listFactors(user);
  if (!factors.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "No two-factor methods yet.";
    list.appendChild(li);
  }
  factors.forEach((f) => {
    const li = document.createElement("li");
    const label = document.createElement("span");
    const kind = f.factorId === "totp" ? "Authenticator app" : f.factorId === "phone" ? `SMS ${f.phoneNumber || ""}` : f.factorId;
    label.textContent = `${f.displayName || kind} · ${kind} · added ${new Date(f.enrollmentTime).toLocaleDateString()}`;
    const btn = document.createElement("button");
    btn.className = "btn-ghost";
    btn.type = "button";
    btn.textContent = "Remove";
    btn.addEventListener("click", async () => {
      clear();
      if (!confirm("Remove this two-factor method?")) return;
      try {
        await unenroll(user, f);
        show("sec-info", "Two-factor method removed.");
        render();
      } catch (err) { fail(err); }
    });
    li.append(label, btn);
    list.appendChild(li);
  });
}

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
    show("sec-info", "Email verified. You can now set up two-factor.");
  } else {
    show("sec-error", "Still not verified. Check your inbox (and spam) for the link.");
  }
  render();
});

/* ------------------------------- TOTP ------------------------------- */
$("totp-start").addEventListener("click", async () => {
  clear();
  try {
    const { secret, qrUrl, key } = await startTotpEnrollment(user);
    totpSecret = secret;
    const qr = window.qrcode(0, "M");
    qr.addData(qrUrl);
    qr.make();
    $("totp-qr").innerHTML = qr.createSvgTag({ cellSize: 5, margin: 3, scalable: true });
    $("totp-key").textContent = key;
    $("totp-setup").hidden = false;
    $("totp-code").focus();
  } catch (err) { fail(err); }
});
$("totp-verify").addEventListener("click", async () => {
  clear();
  const code = $("totp-code").value.trim();
  if (!/^\d{6}$/.test(code)) return show("sec-error", "Enter the 6-digit code from your app.");
  try {
    await finishTotpEnrollment(user, totpSecret, code);
    totpSecret = null;
    $("totp-setup").hidden = true;
    $("totp-qr").innerHTML = "";
    $("totp-code").value = "";
    show("sec-info", "Authenticator app enabled. You'll be asked for a code when you sign in.");
    render();
  } catch (err) { fail(err); }
});

/* ------------------------------- SMS ------------------------------- */
$("sms-send").addEventListener("click", async () => {
  clear();
  const phone = $("sms-phone").value.replace(/[\s()-]/g, "");
  if (!/^\+\d{8,15}$/.test(phone)) return show("sec-error", "Enter the number in international format, e.g. +15551234567.");
  try {
    smsVerificationId = await startSmsEnrollment(user, phone, "recaptcha-container");
    $("sms-verify-box").hidden = false;
    show("sec-info", "Code sent. Enter it below.");
    $("sms-code").focus();
  } catch (err) { fail(err); }
});
$("sms-verify").addEventListener("click", async () => {
  clear();
  const code = $("sms-code").value.trim();
  if (!/^\d{6}$/.test(code)) return show("sec-error", "Enter the 6-digit code.");
  try {
    await finishSmsEnrollment(user, smsVerificationId, code);
    smsVerificationId = null;
    $("sms-verify-box").hidden = true;
    $("sms-code").value = "";
    show("sec-info", "SMS two-factor enabled.");
    render();
  } catch (err) { fail(err); }
});
