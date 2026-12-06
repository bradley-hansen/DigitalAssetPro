// Sign-up: email OTP (Resend) + phone SMS code (Twilio Verify) via the dap-otp Worker,
// which then creates the Firebase account server-side. The browser never creates users directly.
import { signIn, friendlyError, isConfigured } from "./auth.js?v=50";

const API = "https://dap-otp.brad-g-hansen.workers.dev";
const $ = (id) => document.getElementById(id);
const errorBox = $("form-error"), infoBox = $("form-info");
function show(box, msg) { box.textContent = msg; box.hidden = !msg; }
function clear() { show(errorBox, ""); show(infoBox, ""); }

const MSG = {
  invalid_email: "That email address doesn't look right.",
  too_soon: "Please wait a minute before requesting another code.",
  rate_limited: "Too many requests. Please try again later.",
  email_send_failed: "We couldn't send the email. Please try again in a moment.",
  email_setup: "Email verification is being set up. Please try again soon.",
  invalid_code: "That code isn't right. Check it and try again.",
  code_expired: "That code expired. Request a new one.",
  too_many_attempts: "Too many wrong codes. Request a new code.",
  email_not_verified: "Verify your email first.",
  phone_setup: "Phone verification is being set up. Please try again soon.",
  invalid_phone: "Enter your mobile number in international format, e.g. +15551234567.",
  sms_send_failed: "We couldn't send the text. Check the number and try again.",
  phone_not_verified: "Verify your phone number first.",
  weak_password: "Choose a stronger password (at least 8 characters).",
  email_exists: "An account with this email already exists. Try signing in instead.",
  phone_exists: "That phone number is already used by another account.",
  signup_disabled: "New sign-ups are currently turned off.",
  create_failed: "We couldn't create your account. Please try again.",
  network: "Network problem. Check your connection and try again.",
  server_error: "Something went wrong on our side. Please try again.",
};

async function api(path, body) {
  let r;
  try {
    r = await fetch(API + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch { return { error: "network" }; }
  try { return await r.json(); } catch { return { error: "server_error" }; }
}
function fail(d) {
  let m = MSG[d.error] || MSG.server_error;
  if (d.error === "invalid_code" && typeof d.attemptsLeft === "number") m += ` (${d.attemptsLeft} attempt${d.attemptsLeft === 1 ? "" : "s"} left)`;
  show(errorBox, m);
}
async function busy(btn, fn) {
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = "Please wait…";
  try { await fn(); } finally { btn.disabled = false; btn.textContent = label; }
}
function step(n) {
  $("step-email").hidden = n !== 1;
  $("step-phone").hidden = n !== 2;
  $("step-pass").hidden = n !== 3;
  [1, 2, 3].forEach((i) => $("st-" + i).classList.toggle("on", i <= n));
}

const state = { email: "", phone: "" };
if (!isConfigured) document.querySelectorAll("#auth-form button").forEach((b) => (b.disabled = true));

/* Step 1: email code */
async function sendEmail() {
  clear();
  const email = $("email").value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return show(errorBox, MSG.invalid_email);
  const d = await api("/otp/send", { email });
  if (d.error) return fail(d);
  state.email = email;
  $("email").readOnly = true;
  $("send-email-code").hidden = true;
  $("email-code-box").hidden = false;
  show(infoBox, `We sent a 6-digit code to ${email}. It expires in 10 minutes.`);
  $("email-code").focus();
}
$("send-email-code").addEventListener("click", (e) => busy(e.currentTarget, sendEmail));
$("resend-email").addEventListener("click", (e) => { e.preventDefault(); sendEmail(); });
$("change-email").addEventListener("click", (e) => {
  e.preventDefault(); clear();
  $("email").readOnly = false; $("send-email-code").hidden = false; $("email-code-box").hidden = true; $("email").focus();
});
$("verify-email-code").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  clear();
  const code = $("email-code").value.trim();
  if (!/^\d{6}$/.test(code)) return show(errorBox, "Enter the 6-digit code.");
  const d = await api("/otp/verify", { email: state.email, code });
  if (d.error) return fail(d);
  show(infoBox, "Email verified. Now verify your mobile number.");
  step(2);
  $("phone").focus();
}));

/* Step 2: phone code */
$("send-phone-code").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  clear();
  let phone = $("phone").value.replace(/[\s().-]/g, "");
  if (/^\d{10}$/.test(phone)) phone = "+1" + phone;
  else if (/^1\d{10}$/.test(phone)) phone = "+" + phone;
  else if (/^\d{8,15}$/.test(phone)) phone = "+" + phone;
  $("phone").value = phone;
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) return show(errorBox, MSG.invalid_phone);
  const d = await api("/phone/send", { email: state.email, phone });
  if (d.error) return fail(d);
  state.phone = phone;
  $("phone-code-box").hidden = false;
  show(infoBox, `We texted a code to ${phone}.`);
  $("phone-code").focus();
}));
$("verify-phone-code").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  clear();
  const code = $("phone-code").value.trim();
  if (!/^\d{4,10}$/.test(code)) return show(errorBox, "Enter the code from the text message.");
  const d = await api("/phone/verify", { email: state.email, phone: state.phone, code });
  if (d.error) return fail(d);
  show(infoBox, "Phone verified. Choose a password to finish.");
  step(3);
  $("password").focus();
}));

/* Step 3: create account (server-side), then sign in */
$("submit-btn").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  clear();
  const password = $("password").value;
  if (password.length < 8) return show(errorBox, "Password must be at least 8 characters.");
  if (password !== $("confirm").value) return show(errorBox, "Passwords don't match.");
  const d = await api("/account/create", { email: state.email, phone: state.phone, password, name: $("name").value.trim() });
  if (d.error) return fail(d);
  try {
    await signIn(state.email, password);
    window.location.replace("dashboard.html");
  } catch (err) {
    show(errorBox, friendlyError(err));
  }
}));

// Enter key: trigger the visible step's primary action.
$("auth-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const btn = [...document.querySelectorAll("#auth-form .btn-primary")].find((b) => b.offsetParent !== null);
  if (btn) btn.click();
});
