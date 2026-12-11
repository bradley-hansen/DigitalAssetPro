// Security page: Google account (link / change / remove), account info,
// and custom two-factor switches (SMS via Twilio + authenticator app) backed by the dap-otp Worker.
import { watchUser, signOutUser } from "./auth.js?v=55";
import {
  googleInfo, canRemoveGoogle, methodsLabel, hasPassword, linkGoogle, finishLinkRedirect, unlinkGoogle,
  linkError, reauthWithPassword, reauthWithGoogle, normalizePhone,
  loadAvatar, prepareAvatarFile, putAvatar, deleteAvatar, paintAvatar, writeAvatarCache,
} from "./account.js?v=55";
import { mfaApi, mfaHeaders, API, requireSecondFactor, getStatus, mfaMessage, passkeySupported, addPasskey, passkeySecondFactor, passkeyError, deviceLabel, clearDeviceToken } from "./twofa.js?v=55";

const $ = (id) => document.getElementById(id);
let user = null;
let status = null;
let busy = false;
let started = false;
let wsStarted = false;

function show(id, msg) { const b = $(id); b.textContent = msg; b.hidden = !msg; }
function clear() { show("sec-error", ""); show("sec-info", ""); }
const apiFail = (r) => { show("sec-error", mfaMessage(r.data && r.data.error)); };

/* ------------------------------- session ------------------------------- */
watchUser(async (u) => {
  if (!u) { window.location.replace("signin.html"); return; }
  user = u;
  if (!started) {
    try {
      const st = await requireSecondFactor(u, "security.html");
      if (!st) return; // redirected to the code step
      status = st;
    } catch (err) {
      $("loading").textContent = "Couldn't check your two-factor status (" + (err.code || "network") + "). Reload the page to try again.";
      return;
    }
    started = true;
  }
  $("loading").hidden = true;
  $("app").hidden = false;
  $("user-email").textContent = u.email || "";
  render();
  loadAvatar(u, $("acct-avatar")).then((url) => {
    if ($("avatar-remove")) $("avatar-remove").hidden = !url;
  });
  if (!wsStarted) { wsStarted = true; loadWalletSec(); loadBtcAddr(); loadXrpAddr(); }
});

$("signout").addEventListener("click", async () => {
  try { await signOutUser(); } catch (_) {}
  window.location.replace("signin.html");
});

// Finish a Google link that fell back to a full-page redirect.
finishLinkRedirect()
  .then((u) => { if (u) { show("sec-info", "Google account linked."); if (user) render(); } })
  .catch((err) => show("sec-error", linkError(err)));

async function refreshStatus() {
  const r = await getStatus(user);
  if (r.ok) status = r.data;
  else apiFail(r);
  render();
}

/* ------------------------------- render ------------------------------- */
function render() {
  if (!user) return;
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

  // 2FA
  $("twofa-loading").hidden = !!status;
  if (!status) return;
  const smsOn = status.sms.enabled, totpOn = status.totp.enabled;
  const settingUpSms = !$("sms-setup").hidden, settingUpTotp = !$("totp-setup").hidden;
  $("sms-toggle").disabled = false;
  $("totp-toggle").disabled = false;
  $("sms-toggle").checked = smsOn || settingUpSms;
  $("totp-toggle").checked = totpOn || settingUpTotp;
  $("sms-status").textContent = smsOn ? `On · ${status.sms.phone}` : settingUpSms ? "Setting up…" : "Off";
  $("totp-status").textContent = totpOn ? "On" : settingUpTotp ? "Setting up…" : "Off";

  // Passkeys
  const pks = (status.passkey && status.passkey.list) || [];
  const pkOn = pks.length > 0;
  const pkOk = passkeySupported();
  $("pk-toggle").disabled = !pkOk && !pkOn;
  $("pk-toggle").checked = pkOn;
  $("pk-status").textContent = pkOn ? `On · ${pks.length} passkey${pks.length > 1 ? "s" : ""}` : pkOk ? "Off" : "Not supported in this browser";
  $("pk-box").hidden = !pkOn;
  $("pk-add").disabled = !pkOk;
  const pl = $("pk-list");
  pl.innerHTML = "";
  pks.forEach((p) => {
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = `${p.label} · added ${new Date(p.created).toLocaleDateString()}${p.synced ? " · synced" : ""}${p.lastUsed ? " · last used " + new Date(p.lastUsed).toLocaleDateString() : ""}`;
    const actions = document.createElement("span");
    actions.className = "sec-actions";
    const ren = document.createElement("button");
    ren.className = "btn-ghost"; ren.type = "button"; ren.textContent = "Rename";
    ren.addEventListener("click", () => renamePasskey(p));
    const rm = document.createElement("button");
    rm.className = "btn-ghost"; rm.type = "button"; rm.textContent = "Remove";
    rm.addEventListener("click", () => removePasskeys([p]));
    actions.append(ren, rm);
    li.append(label, actions);
    pl.appendChild(li);
  });

  const list = $("factor-list");
  list.innerHTML = "";
  const items = [];
  if (pkOn) items.push(["passkey", `Passkeys · ${pks.length}`]);
  if (totpOn) items.push(["totp", "Authenticator app"]);
  if (smsOn) items.push(["sms", `Text message · ${status.sms.phone}`]);
  if (!items.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "No two-factor methods are on yet.";
    list.appendChild(li);
  }
  items.forEach(([kind, text]) => {
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = text;
    const btn = document.createElement("button");
    btn.className = "btn-ghost";
    btn.type = "button";
    btn.textContent = "Turn off";
    btn.addEventListener("click", () => (kind === "passkey" ? removePasskeys(pks) : turnOff(kind)));
    li.append(label, btn);
    list.appendChild(li);
  });
  const rl = $("recovery-left");
  rl.hidden = !status.enabled;
  rl.textContent = `Recovery codes left: ${status.recoveryLeft}`;

  const devices = status.devices || [];
  $("devices-card").hidden = !devices.length;
  const dl = $("device-list");
  dl.innerHTML = "";
  devices.forEach((d) => {
    const li = document.createElement("li");
    const label = document.createElement("span");
    const when = d.lastUsed || d.created;
    label.textContent = `${d.label || "Device"}${d.current ? " · this device" : ""} · last used ${when ? new Date(when).toLocaleDateString() : "—"}`;
    const btn = document.createElement("button");
    btn.className = "btn-ghost"; btn.type = "button"; btn.textContent = "Forget";
    btn.addEventListener("click", () => forgetDevice(d));
    li.append(label, btn);
    dl.appendChild(li);
  });
}

function showRecoveryCodes(codes) {
  if (!codes || !codes.length) return;
  const ul = $("recovery-list");
  ul.innerHTML = "";
  codes.forEach((c) => { const li = document.createElement("li"); li.textContent = c; ul.appendChild(li); });
  $("recovery-card").hidden = false;
  $("recovery-card").scrollIntoView({ behavior: "smooth", block: "center" });
}
$("recovery-copy").addEventListener("click", async () => {
  const text = [...$("recovery-list").children].map((li) => li.textContent).join("\n");
  try { await navigator.clipboard.writeText(text); show("sec-info", "Recovery codes copied."); }
  catch (_) { show("sec-error", "Couldn't copy automatically. Select and copy them by hand."); }
});
$("recovery-done").addEventListener("click", () => {
  if (!confirm("Did you save your recovery codes? They won't be shown again.")) return;
  $("recovery-list").innerHTML = "";
  $("recovery-card").hidden = true;
});

async function guarded(fn) {
  if (busy) return;
  busy = true;
  try { await fn(); } catch (err) { show("sec-error", linkError(err)); } finally { busy = false; }
}

/* ------------------------- Firebase re-authentication (Google link/unlink) ------------------------- */
function reauthenticate() {
  return new Promise((resolve, reject) => {
    const dlg = $("reauth-dialog");
    const err = (m) => { $("reauth-error").textContent = m; $("reauth-error").hidden = !m; };
    const hasPw = hasPassword(user), hasG = !!googleInfo(user);
    const cleanup = () => { dlg.hidden = true; $("reauth-pw").value = ""; err(""); };
    $("reauth-pw-field").hidden = !hasPw;
    $("reauth-pw-btn").hidden = !hasPw;
    $("reauth-google-btn").hidden = !hasG;
    err("");
    dlg.hidden = false;
    (hasPw ? $("reauth-pw") : $("reauth-google-btn")).focus();
    const handle = async (fn) => {
      err("");
      try { await fn(); cleanup(); resolve(); }
      catch (e) {
        err(e.code === "auth/wrong-password" || e.code === "auth/invalid-credential" ? "Incorrect password."
          : e.code === "auth/popup-closed-by-user" ? "Google window closed." : linkError(e));
      }
    };
    $("reauth-pw-btn").onclick = () => handle(() => reauthWithPassword(user, $("reauth-pw").value));
    $("reauth-pw").onkeydown = (ev) => { if (ev.key === "Enter") $("reauth-pw-btn").click(); };
    $("reauth-google-btn").onclick = () => handle(() => reauthWithGoogle(user));
    $("reauth-cancel").onclick = (ev) => {
      ev.preventDefault(); cleanup();
      reject(Object.assign(new Error("cancelled"), { code: "app/reauth-cancelled" }));
    };
  });
}
async function sensitive(op) {
  try { return await op(); }
  catch (err) {
    if (err && err.code === "auth/requires-recent-login") { await reauthenticate(); return op(); }
    throw err;
  }
}

/* ------------------------- Google link / change / remove ------------------------- */
$("google-link").addEventListener("click", () => guarded(async () => {
  clear();
  await sensitive(() => linkGoogle(user));
  await user.reload();
  show("sec-info", "Google account linked.");
  render();
}));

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
}));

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
    show("sec-error", `${linkError(err)} Your previous Google account was unlinked; use “Link Google account” to link one.`);
  }
  render();
}));

/* ------------------------- confirm-with-code dialog (turning off) ------------------------- */
function askForCode() {
  return new Promise((resolve) => {
    const dlg = $("code-dialog");
    const sel = $("code-method");
    const err = (m) => { $("code-error").textContent = m; $("code-error").hidden = !m; };
    sel.innerHTML = "";
    const add = (v, t) => { const o = document.createElement("option"); o.value = v; o.textContent = t; sel.appendChild(o); };
    if (status.totp.enabled) add("totp", "Authenticator app");
    if (status.sms.enabled) add("sms", `Text message to ${status.sms.phone}`);
    if (status.passkey && status.passkey.enabled && passkeySupported()) add("passkey", "Passkey");
    add("recovery", "Recovery code");
    if (status.totp.enabled) sel.value = "totp";
    else if (status.sms.enabled) sel.value = "sms";
    const sync = () => {
      $("code-send").hidden = sel.value !== "sms";
      $("code-input").value = "";
      const hideCode = sel.value === "passkey";
      $("code-input").closest(".field").hidden = hideCode;
      $("code-ok").textContent = hideCode ? "Use passkey" : "Confirm";
    };
    sel.onchange = sync; sync();
    err("");
    dlg.hidden = false;
    const hideCode = sel.value === "passkey";
    if (!hideCode) $("code-input").focus();
    else $("code-ok").focus();
    const close = (v) => { dlg.hidden = true; err(""); resolve(v); };
    $("code-send").onclick = async () => {
      err("");
      const r = await mfaApi(user, "/mfa/challenge/send");
      if (!r.ok) return err(mfaMessage(r.data.error));
      err(""); $("code-input").focus();
    };
    $("code-ok").onclick = () => {
      if (sel.value === "passkey") return close({ method: "passkey" });
      const code = $("code-input").value.trim();
      if (!code) return err("Enter the code.");
      close({ method: sel.value, code });
    };
    $("code-input").onkeydown = (ev) => { if (ev.key === "Enter") $("code-ok").click(); };
    $("code-cancel").onclick = (ev) => { ev.preventDefault(); close(null); };
  });
}

// Calls an endpoint that needs a recent 2FA check; asks for a code or a passkey if needed.
// Resolves the API result, or null if the user cancelled.
async function withFresh(path, body) {
  let r = await mfaApi(user, path, body);
  if (r.ok || r.data.error !== "fresh_required") return r;
  const c = await askForCode();
  if (!c) { render(); return null; }
  if (c.method === "passkey") {
    try { await passkeySecondFactor(user); } catch (err) { show("sec-error", passkeyError(err)); return null; }
    return mfaApi(user, path, body);
  }
  return mfaApi(user, path, { ...body, ...c });
}

async function turnOff(kind) {
  clear();
  const name = kind === "totp" ? "authenticator app" : "text message";
  if (!confirm(`Turn off ${name} two-factor?`)) return render();
  if (busy) return;
  busy = true;
  try {
    const r = await withFresh(`/mfa/${kind}/disable`, {});
    if (!r) return;
    if (!r.ok) return apiFail(r);
    show("sec-info", `${name[0].toUpperCase() + name.slice(1)} two-factor is off.${r.data.enabled ? "" : " Your old recovery codes no longer work."}`);
  } finally {
    busy = false;
    await refreshStatus();
  }
}

function closeTotpSetup() {
  $("totp-setup").hidden = true;
  $("totp-qr").innerHTML = "";
  $("totp-key").textContent = "";
  $("totp-code").value = "";
}
function closeSmsSetup() {
  $("sms-setup").hidden = true;
  $("sms-verify-box").hidden = true;
  $("sms-code").value = "";
}

/* ------------------------------- TOTP switch ------------------------------- */
$("totp-toggle").addEventListener("change", async (e) => {
  clear();
  if (!e.target.checked) {
    if (status.totp.enabled) return turnOff("totp");
    closeTotpSetup(); return render();
  }
  if (status.totp.enabled || busy) return render();
  busy = true;
  try {
    const r = await mfaApi(user, "/mfa/totp/setup");
    if (!r.ok) { closeTotpSetup(); return apiFail(r); }
    const qr = window.qrcode(0, "M");
    qr.addData(r.data.otpauth);
    qr.make();
    $("totp-qr").innerHTML = qr.createSvgTag({ cellSize: 5, margin: 3, scalable: true });
    $("totp-key").textContent = r.data.secret.replace(/(.{4})/g, "$1 ").trim();
    $("totp-setup").hidden = false;
    $("totp-code").focus();
  } finally { busy = false; render(); }
});
$("totp-cancel").addEventListener("click", () => { clear(); closeTotpSetup(); render(); });
$("totp-verify").addEventListener("click", async () => {
  clear();
  const code = $("totp-code").value.replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) return show("sec-error", "Enter the 6-digit code from your app.");
  if (busy) return;
  busy = true;
  try {
    const r = await mfaApi(user, "/mfa/totp/enable", { code });
    if (!r.ok) return apiFail(r);
    closeTotpSetup();
    show("sec-info", "Authenticator app is on. You'll be asked for a code when you sign in.");
    showRecoveryCodes(r.data.recoveryCodes);
  } finally { busy = false; await refreshStatus(); }
});

/* ------------------------------- SMS switch ------------------------------- */
$("sms-toggle").addEventListener("change", (e) => {
  clear();
  if (!e.target.checked) {
    if (status.sms.enabled) return turnOff("sms");
    closeSmsSetup(); return render();
  }
  if (status.sms.enabled) return render();
  $("sms-setup").hidden = false;
  if (!$("sms-phone").value && user.phoneNumber) $("sms-phone").value = user.phoneNumber;
  $("sms-phone").focus();
  render();
});
$("sms-cancel").addEventListener("click", () => { clear(); closeSmsSetup(); render(); });
$("sms-send").addEventListener("click", async () => {
  clear();
  const phone = normalizePhone($("sms-phone").value);
  if (!phone) return show("sec-error", "Enter your mobile number, e.g. +15551234567 (10-digit US numbers get +1 automatically).");
  $("sms-phone").value = phone;
  if (busy) return;
  busy = true;
  try {
    const r = await mfaApi(user, "/mfa/sms/send", { phone });
    if (!r.ok) return apiFail(r);
    $("sms-verify-box").hidden = false;
    show("sec-info", `Code sent to ${r.data.phone}. Enter it below.`);
    $("sms-code").focus();
  } finally { busy = false; }
});
$("sms-verify").addEventListener("click", async () => {
  clear();
  const code = $("sms-code").value.trim();
  if (!/^\d{6}$/.test(code)) return show("sec-error", "Enter the 6-digit code.");
  if (busy) return;
  busy = true;
  try {
    const r = await mfaApi(user, "/mfa/sms/enable", { code });
    if (!r.ok) return apiFail(r);
    closeSmsSetup();
    show("sec-info", "Text-message two-factor is on.");
    showRecoveryCodes(r.data.recoveryCodes);
  } finally { busy = false; await refreshStatus(); }
});

/* ------------------------------- passkeys ------------------------------- */
async function addPasskeyFlow() {
  clear();
  if (busy) return;
  const label = (prompt("Name this passkey (you can rename it later):", deviceLabel()) || "").trim();
  if (!label) { render(); return; }
  busy = true;
  try {
    const d = await addPasskey(user, label);
    show("sec-info", "Passkey added. You can use it for the 2FA step, or to sign in without a password.");
    showRecoveryCodes(d.recoveryCodes);
  } catch (err) {
    show("sec-error", passkeyError(err));
  } finally { busy = false; await refreshStatus(); }
}
async function renamePasskey(p) {
  clear();
  const label = (prompt("New name for this passkey:", p.label) || "").trim();
  if (!label || label === p.label) return;
  const r = await mfaApi(user, "/mfa/passkey/rename", { id: p.id, label });
  if (!r.ok) return apiFail(r);
  show("sec-info", "Passkey renamed.");
  await refreshStatus();
}
async function removePasskeys(list) {
  clear();
  if (!list.length) return render();
  const what = list.length === 1 ? `the passkey “${list[0].label}”` : `all ${list.length} passkeys`;
  if (!confirm(`Remove ${what}? Also delete it from your device's password manager if you won't use it again.`)) return render();
  if (busy) return;
  busy = true;
  try {
    for (const p of list) {
      const r = await withFresh("/mfa/passkey/delete", { id: p.id });
      if (!r) return;
      if (!r.ok) return apiFail(r);
    }
    show("sec-info", list.length === 1 ? "Passkey removed." : "Passkeys removed.");
  } finally { busy = false; await refreshStatus(); }
}
$("pk-add").addEventListener("click", addPasskeyFlow);
$("pk-toggle").addEventListener("change", (e) => {
  const on = e.target.checked;
  const pks = (status.passkey && status.passkey.list) || [];
  if (on && !pks.length) return addPasskeyFlow();
  if (!on && pks.length) return removePasskeys(pks);
  render();
});

async function forgetDevice(d) {
  clear();
  if (!confirm(`Forget “${d.label || "this device"}”? The next sign-in there will ask for a code or passkey again.`)) return;
  const r = await mfaApi(user, "/mfa/device/forget", { id: d.id });
  if (!r.ok) return apiFail(r);
  if (d.current) clearDeviceToken(user.uid);
  show("sec-info", "Device forgotten.");
  await refreshStatus();
}
$("device-forget-all").addEventListener("click", async () => {
  clear();
  if (!confirm("Forget all trusted devices? The next sign-in on each one will ask for a code or passkey again.")) return;
  const r = await mfaApi(user, "/mfa/device/forget-all");
  if (!r.ok) return apiFail(r);
  clearDeviceToken(user.uid);
  show("sec-info", "All trusted devices forgotten.");
  await refreshStatus();
});


/* ------------------------- Wallet security: Allow list + Transfer protection ------------------------- */
// Server-side rules live in the dap-otp Worker (KV). This is only the editor. Changes need a fresh 2FA check (withFresh).
let ws = null, wsTimer = 0, wsSkew = 0;
const WS_ERR = {
  invalid_xrp_address: "That isn't a valid XRP address (a classic address starts with r).", xrp_xaddress: "Use the classic r-address (X-addresses aren't accepted).",
  label_required: "Give the address a label.", invalid_chain: "Pick BSC, Ethereum, Base, or Solana.", invalid_address: "That isn't a valid address (0x followed by 40 hex characters).",
  wrong_network_address: "That looks like a Solana or other non-EVM address. Use an 0x address.", bad_checksum: "The address checksum doesn't match. Check it for typos.",
  recipient_is_wallet: "That's your hot wallet's own address.", recipient_is_contract: "That's a token or router contract, not a wallet.", already_allowlisted: "That address is already on the list for this network.",
  allowlist_full: "The Allow list is full (25 addresses). Remove one first.", invalid_threshold: "Enter a threshold between $1 and $1,000,000.", invalid_delay: "Pick 6, 12, 24, or 48 hours.",
  wrong_network_address_sol: "That's an 0x (EVM) address. Pick BSC, Ethereum, or Base for it, or paste a Solana address.", invalid_sol_address: "That isn't a valid Solana address.",
  recipient_off_curve: "That Solana address is a program account, not a wallet.",
  robinhood_add_separate: "Robinhood addresses are added in the Robinhood MCP section below.", robinhood_address_locked: "A Robinhood address can't be edited. Remove it and add the new one.",
  sms_not_configured: "Text-message codes aren't set up on your account yet. Turn on text-message 2FA above first.", totp_not_configured: "Turn on the authenticator app above first. A Robinhood address needs an authenticator code, a text code and an email code.",
  email_not_configured: "Emailed codes aren't available for your account right now, so Robinhood addresses can't be added yet.", email_send_failed: "Couldn't send the email. Try again in a minute.", too_soon: "Wait a minute before asking for another code.",
  invalid_email_code: "That email code isn't right.", email_code_expired: "The email code expired or wasn't sent. Ask for a new one.",
  own_account_required: "Confirm this is a deposit address from your Robinhood MCP account.", all_codes_required: "Enter all three codes: authenticator, text message and email.", invalid_totp_code: "That authenticator code isn't right. Wait for the next one and try again.", invalid_sms_code: "That text-message code isn't right. Ask for a new one if it expired.",
  too_many_attempts: "Too many wrong codes. Try again in a few minutes.",
  mfa_not_enabled: "Turn on two-factor authentication above first. These settings need a 2FA check.", rate_limited: "Too many changes. Try again later.", nothing_to_change: "Nothing to change.",
};
const wsMsg = (e) => WS_ERR[e] || mfaMessage(e) || `Something went wrong (${e || "error"}).`;
const wsMoney = (n) => "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
const wsNow = () => Date.now() + wsSkew;
function wsLeft(ms) { const m = Math.max(0, Math.ceil(ms / 60000)), h = Math.floor(m / 60); return h >= 1 ? `${h}h ${m % 60}m` : `${m % 60}m`; }
function wsApply(d) {
  ws = { allowlist: d.allowlist || [], protect: d.protect || {}, allowHoldHours: d.allowHoldHours || 48, robinhood: d.robinhood || { smsReady: false, totpReady: false, emailReady: false, phone: "", email: "" } };
  if (d.now) wsSkew = Date.parse(d.now) - Date.now();
  $("ws-loading").hidden = true;
  renderAllow(); renderProtect(); renderRh();
}
async function loadWalletSec() {
  const r = await mfaApi(user, "/wallet/security/state", {});
  if (!r.ok) { $("ws-loading").textContent = "Couldn't load wallet security (" + (r.data && r.data.error || r.status) + ")."; return; }
  wsApply(r.data);
  setWsTab(location.hash === "#transfer-protection" ? "protect" : "allow");
  if (location.hash === "#robinhood") $("rh-section").scrollIntoView({ block: "start" });
  else if (location.hash === "#allowlist" || location.hash === "#transfer-protection") $("wallet-sec").scrollIntoView({ block: "start" });
  clearInterval(wsTimer); wsTimer = setInterval(() => { if (ws) { renderAllow(); renderProtect(true); } }, 30000);
}
function setWsTab(which) {
  for (const k of ["allow", "protect"]) {
    const on = k === which;
    $("tab-" + k).classList.toggle("on", on); $("tab-" + k).setAttribute("aria-selected", String(on));
    $("panel-" + k).hidden = !on;
  }
}
$("tab-allow").addEventListener("click", () => setWsTab("allow"));
$("tab-protect").addEventListener("click", () => setWsTab("protect"));
const CHAIN_NAME = { bsc: "BSC", eth: "Ethereum", base: "Base", solana: "Solana", xrpl: "XRP Ledger" };
$("allow-chain").addEventListener("change", () => { const c = $("allow-chain").value; $("allow-addr").placeholder = c === "solana" ? "Solana address…" : c === "xrpl" ? "XRP address (starts with r)…" : "0x…"; });
const RH_LABEL = "Robinhood MCP (••6892)";
let wsEditId = null, rhSent = false, rhEmailSent = false;
function resetAllowForm() {
  wsEditId = null;
  $("allow-label").value = "";
  $("allow-addr").value = "";
  $("allow-add").textContent = "Add to Allow list";
  $("allow-cancel").hidden = true;
}
function startAllowEdit(e) {
  wsEditId = e.id;
  $("allow-label").value = e.label;
  $("allow-chain").value = e.chain;
  $("allow-addr").value = e.address;
  $("allow-add").textContent = "Save changes";
  $("allow-cancel").hidden = false;
  $("allow-form").scrollIntoView({ block: "nearest" });
}
function allowRow(e, instant) {
  const left = Date.parse(e.usableAt) - wsNow();
  const li = document.createElement("li");
  const main = document.createElement("div"); main.className = "al-main";
  const b = document.createElement("b"); b.textContent = e.label;
  const net = document.createElement("span"); net.className = "al-net"; net.textContent = CHAIN_NAME[e.chain] || e.chain; b.append(net);
  if (e.destination === "robinhood") { const badge = document.createElement("span"); badge.className = "al-badge"; badge.textContent = "Transfer only"; b.append(badge); }
  const addr = document.createElement("span"); addr.className = "al-addr"; addr.textContent = e.address;
  const st = document.createElement("span"); st.className = "al-state" + (left > 0 ? " pend" : "");
  st.textContent = left > 0 ? `Pending, usable in ${wsLeft(left)}` : (instant ? "Active now · approved with authenticator, text and email codes" : "Active");
  main.append(b, addr, st);
  const acts = document.createElement("div"); acts.className = "al-actions";
  if (!instant) {
    const ed = document.createElement("button"); ed.type = "button"; ed.className = "btn-ghost"; ed.textContent = "Edit"; ed.dataset.id = e.id; ed.dataset.act = "edit"; acts.append(ed);
  }
  const rm = document.createElement("button"); rm.type = "button"; rm.className = "btn-danger"; rm.textContent = "Remove"; rm.dataset.id = e.id; rm.dataset.act = "remove";
  acts.append(rm);
  li.append(main, acts);
  return li;
}
function renderAllow() {
  if (!ws) return;
  const ul = $("allow-list"); ul.replaceChildren();
  const std = ws.allowlist.filter((e) => !e.instant);
  if (!std.length) { const li = document.createElement("li"); li.className = "muted"; li.textContent = "No addresses yet. Sends are blocked until you add one."; ul.append(li); }
  for (const e of std) ul.append(allowRow(e, false));
  renderRh();
}
function renderRh() {
  if (!ws) return;
  const ul = $("rh-list"); ul.replaceChildren();
  const inst = ws.allowlist.filter((e) => e.instant);
  if (!inst.length) { const li = document.createElement("li"); li.className = "muted"; li.textContent = "No Robinhood addresses yet. The Transfer button needs one."; ul.append(li); }
  for (const e of inst) ul.append(allowRow(e, true));
  const rs = ws.robinhood || {};
  const ready = rs.smsReady && rs.totpReady && rs.emailReady;
  const note = $("rh-nosms");
  note.textContent = !rs.totpReady ? WS_ERR.totp_not_configured : (!rs.smsReady ? WS_ERR.sms_not_configured : (!rs.emailReady ? WS_ERR.email_not_configured : ""));
  note.hidden = !!ready || !ws;
  for (const id of ["rh-sms", "rh-email", "rh-add", "rh-totp", "rh-sms-code", "rh-email-code", "rh-addr", "rh-label", "rh-chain", "rh-own"]) $(id).disabled = !ready;
  if (ready) { $("rh-sms").textContent = rhSent ? "Text me a new code" : "Text me a code"; $("rh-email").textContent = rhEmailSent ? "Email me a new code" : "Email me a code"; }
}
function wsErr(id, m) { show(id, m); }
$("allow-cancel").addEventListener("click", () => { clear(); resetAllowForm(); });
async function onAllowClick(ev) {
  const b = ev.target.closest("button[data-id]"); if (!b || busy) return;
  const e = ws.allowlist.find((x) => x.id === b.dataset.id); if (!e) return;
  if (b.dataset.act === "edit") { clear(); startAllowEdit(e); return; }
  if (!confirm(`Remove ${e.label} (${CHAIN_NAME[e.chain] || e.chain}) from the Allow list?`)) return;
  clear(); busy = true;
  try {
    const r = await withFresh("/wallet/security/allow/remove", { id: e.id });
    if (!r) return;
    if (!r.ok) return show("sec-error", wsMsg(r.data && r.data.error));
    if (wsEditId === e.id) resetAllowForm();
    wsApply(r.data); show("sec-info", `${e.label} removed from the Allow list.`);
  } finally { busy = false; }
}
$("allow-list").addEventListener("click", onAllowClick);
$("rh-list").addEventListener("click", onAllowClick);
$("allow-add").addEventListener("click", async () => {
  if (busy) return;
  clear(); wsErr("allow-error", "");
  const label = $("allow-label").value.trim(), chain = $("allow-chain").value, address = $("allow-addr").value.trim();
  if (!label) return wsErr("allow-error", WS_ERR.label_required);
  if (chain === "xrpl") {
    if (!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(address)) return wsErr("allow-error", WS_ERR.invalid_xrp_address);
  } else if (chain === "solana") {
    if (/^0x/i.test(address)) return wsErr("allow-error", WS_ERR.wrong_network_address_sol);
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return wsErr("allow-error", WS_ERR.invalid_sol_address);
  } else {
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address) && !/^0x/i.test(address)) return wsErr("allow-error", WS_ERR.wrong_network_address);
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return wsErr("allow-error", WS_ERR.invalid_address);
  }
  busy = true;
  try {
    if (wsEditId) {
      const r = await withFresh("/wallet/security/allow/edit", { id: wsEditId, label, chain, address });
      if (!r) return;
      if (!r.ok) { const e = r.data && r.data.error; return wsErr("allow-error", wsMsg(chain === "solana" && e === "invalid_address" ? "invalid_sol_address" : e)); }
      const reset = !!(r.data && r.data.holdReset);
      wsApply(r.data); resetAllowForm();
      show("sec-info", reset ? `${label} updated. Because the address changed, a new 48-hour hold has started.` : `${label} updated. The 48-hour hold is unchanged.`);
    } else {
      const r = await withFresh("/wallet/security/allow/add", { label, chain, address });
      if (!r) return;
      if (!r.ok) { const e = r.data && r.data.error; return wsErr("allow-error", wsMsg(chain === "solana" && e === "invalid_address" ? "invalid_sol_address" : e)); }
      wsApply(r.data);
      resetAllowForm();
      show("sec-info", `${label} added. It can receive sends after the 48-hour hold.`);
    }
  } finally { busy = false; }
});


const RH_CHAINS = { solana: { label: "Solana", placeholder: "Solana address…" }, eth: { label: "Ethereum", placeholder: "0x…" }, bsc: { label: "BSC", placeholder: "0x…" }, base: { label: "Base", placeholder: "0x…" } };
function rhSyncChain() {
  const ch = $("rh-chain").value;
  const spec = RH_CHAINS[ch] || RH_CHAINS.solana;
  $("rh-addr").placeholder = spec.placeholder;
  $("rh-addr-label").textContent = spec.label + " deposit address";
}
$("rh-chain").addEventListener("change", rhSyncChain);
rhSyncChain();
$("rh-label").value = RH_LABEL;
$("rh-sms").addEventListener("click", async () => {
  if (busy) return;
  clear(); show("rh-error", "");
  busy = true;
  try {
    const r = await mfaApi(user, "/wallet/security/robinhood/sms", {});
    if (!r.ok) return show("rh-error", r.data && r.data.error === "rate_limited" ? "Too many text codes requested. Try again later." : wsMsg(r.data && r.data.error));
    rhSent = true;
    const n = $("rh-sms-note"); n.textContent = `Sent to ${r.data.phone || "your phone"}.`; n.hidden = false;
    renderRh(); $("rh-sms-code").focus();
  } finally { busy = false; }
});
$("rh-email").addEventListener("click", async () => {
  if (busy) return;
  clear(); show("rh-error", "");
  busy = true;
  try {
    const r = await mfaApi(user, "/wallet/security/robinhood/email", {});
    if (!r.ok) return show("rh-error", r.data && r.data.error === "rate_limited" ? "Too many email codes requested. Try again later." : wsMsg(r.data && r.data.error));
    rhEmailSent = true;
    const n = $("rh-email-note"); n.textContent = `Sent to ${r.data.email || "your email"}.`; n.hidden = false;
    renderRh(); $("rh-email-code").focus();
  } finally { busy = false; }
});
$("rh-add").addEventListener("click", async () => {
  if (busy) return;
  clear(); show("rh-error", "");
  const label = $("rh-label").value.trim() || RH_LABEL, address = $("rh-addr").value.trim(), chain = $("rh-chain").value;
  const totpCode = $("rh-totp").value.trim(), smsCode = $("rh-sms-code").value.trim(), emailCode = $("rh-email-code").value.trim();
  if (!$("rh-own").checked) return show("rh-error", WS_ERR.own_account_required);
  if (chain === "solana") {
    if (/^0x/i.test(address)) return show("rh-error", WS_ERR.wrong_network_address_sol);
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return show("rh-error", WS_ERR.invalid_sol_address);
  } else {
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address) && !/^0x/i.test(address)) return show("rh-error", WS_ERR.wrong_network_address);
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return show("rh-error", WS_ERR.invalid_address);
  }
  if (!totpCode || !smsCode || !emailCode) return show("rh-error", WS_ERR.all_codes_required);
  busy = true;
  try {
    const r = await mfaApi(user, "/wallet/security/robinhood/add", { label, chain, address, totpCode, smsCode, emailCode, confirmOwnAccount: true });
    if (!r.ok) { const e = r.data && r.data.error; return show("rh-error", wsMsg(chain === "solana" && e === "invalid_address" ? "invalid_sol_address" : e)); }
    wsApply(r.data);
    $("rh-addr").value = ""; $("rh-totp").value = ""; $("rh-sms-code").value = ""; $("rh-email-code").value = ""; $("rh-label").value = RH_LABEL; $("rh-own").checked = false; rhSent = false; rhEmailSent = false; $("rh-sms-note").hidden = true; $("rh-email-note").hidden = true; rhSyncChain(); renderRh();
    show("sec-info", `${label} added. It's active now: use the Transfer button on the dashboard.`);
  } finally { busy = false; }
});
let protectDirty = false;
function renderProtect(tick) {
  if (!ws || !ws.protect) return;
  const p = ws.protect, pend = p.pending || {};
  const now = $("protect-now"); now.replaceChildren();
  const row = (k, v) => { const d = document.createElement("div"); const dt = document.createElement("dt"); dt.textContent = k; const dd = document.createElement("dd"); dd.textContent = v; d.append(dt, dd); now.append(d); };
  row("Daily threshold", wsMoney(p.thresholdUsd)); row("Time delay", `${p.delayHours} hours`);
  row("Sent in the last 24h", wsMoney(p.rollingSendUsd || 0)); row("Hot wallet limits", "$25 per tx · $50 per day");
  const lines = [];
  if (pend.thresholdUsd) lines.push(`Threshold changes to ${wsMoney(pend.thresholdUsd.value)} in ${wsLeft(Date.parse(pend.thresholdUsd.effectiveAt) - wsNow())}.`);
  if (pend.delayHours) lines.push(`Delay changes to ${pend.delayHours.value} hours in ${wsLeft(Date.parse(pend.delayHours.effectiveAt) - wsNow())}.`);
  const box = $("protect-pending"); box.textContent = lines.length ? "Scheduled (loosening waits out your current delay): " + lines.join(" ") : ""; box.hidden = !lines.length;
  $("protect-cancel").hidden = !lines.length;
  if (!tick || !protectDirty) { $("protect-threshold").value = p.thresholdUsd; $("protect-delay").value = String(p.delayHours); }
}
$("protect-threshold").addEventListener("input", () => { protectDirty = true; });
$("protect-delay").addEventListener("change", () => { protectDirty = true; });
$("protect-save").addEventListener("click", async () => {
  if (busy || !ws) return;
  clear(); wsErr("protect-error", "");
  const t = Number($("protect-threshold").value), d = Number($("protect-delay").value), cur = ws.protect;
  if (!Number.isFinite(t) || t < 1 || t > 1000000) return wsErr("protect-error", WS_ERR.invalid_threshold);
  const body = {};
  if (t !== cur.thresholdUsd) body.thresholdUsd = t;
  if (d !== cur.delayHours) body.delayHours = d;
  if (!Object.keys(body).length) return wsErr("protect-error", WS_ERR.nothing_to_change);
  busy = true;
  try {
    const r = await withFresh("/wallet/security/protect", body);
    if (!r) return;
    if (!r.ok) return wsErr("protect-error", wsMsg(r.data && r.data.error));
    protectDirty = false; wsApply(r.data);
    const pend = r.data.protect.pending || {};
    show("sec-info", pend.thresholdUsd || pend.delayHours ? "Saved. Tightening applied now; loosening is scheduled after your current delay." : "Protection updated.");
  } finally { busy = false; }
});
$("protect-cancel").addEventListener("click", async () => {
  if (busy) return;
  clear(); busy = true;
  try {
    const r = await withFresh("/wallet/security/protect/cancel", {});
    if (!r) return;
    if (!r.ok) return wsErr("protect-error", wsMsg(r.data && r.data.error));
    protectDirty = false; wsApply(r.data); show("sec-info", "Scheduled change canceled.");
  } finally { busy = false; }
});


/* ------------------------- Bitcoin and XRP wallet addresses (view only, multiple) ------------------------- */
// Public addresses only, saved in the dap-otp Worker. Changes need a fresh 2FA check (withFresh).
const BTC_ERR = {
  invalid_btc_address: "That isn't a valid Bitcoin address. Use a native SegWit address that starts with bc1q or bc1p (copy it again to avoid typos).",
  btc_not_segwit: "That's an older-style address (starts with 1 or 3). Use a native SegWit address that starts with bc1q or bc1p.",
  nothing_to_change: "That's already saved.",
  duplicate_address: "That Bitcoin address is already in your list. Edit it instead.",
  too_many_addresses: "You can save up to 10 Bitcoin addresses.",
  mfa_not_enabled: "Turn on two-factor authentication above first. This setting needs a 2FA check.",
  rate_limited: "Too many changes. Try again later.",
};
const XRP_ERR = {
  invalid_xrp_address: "That isn't a valid classic XRP address. Use an address that starts with r (copy it again to avoid typos).",
  invalid_xrp_memo: "Memo / destination tag must be digits only, from 0 to 4294967295.",
  xrp_memo_mismatch: "The memo in the address and the Memo field don't match.",
  xrp_xaddress: "That's an X-address. Paste the classic r-address and put the destination tag in the Memo field.",
  nothing_to_change: "That's already saved.",
  duplicate_address: "That XRP address is already in your list. Edit it instead.",
  too_many_addresses: "You can save up to 10 XRP addresses.",
  mfa_not_enabled: "Turn on two-factor authentication above first. This setting needs a 2FA check.",
  rate_limited: "Too many changes. Try again later.",
};
const btcMsg = (e, d) => (d && d.hint) || BTC_ERR[e] || mfaMessage(e) || `Something went wrong (${e || "error"}).`;
const xrpMsg = (e, d) => (d && d.hint) || XRP_ERR[e] || mfaMessage(e) || `Something went wrong (${e || "error"}).`;
let btcList = [], btcEditId = null;
let xrpList = [], xrpEditId = null;

function shortAddr(a) { const s = String(a || ""); return s.length > 14 ? s.slice(0, 6) + "…" + s.slice(-4) : s; }
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}
function addrRowsFrom(d) {
  if (d && Array.isArray(d.addresses) && d.addresses.length) return d.addresses.filter((e) => e && e.address);
  if (d && d.address) return [{ id: d.id || "migrated", address: d.address, heldAt: d.heldAt || "", memo: d.memo || "", enteredAmount: d.enteredAmount || null }];
  return [];
}
function clearAddrForm(kind) {
  const isBtc = kind === "btc";
  if (isBtc) {
    btcEditId = null;
    if ($("btc-input")) $("btc-input").value = "";
    if ($("btc-held")) $("btc-held").value = "";
  } else {
    xrpEditId = null;
    if ($("xrp-input")) $("xrp-input").value = "";
    if ($("xrp-memo")) $("xrp-memo").value = "";
    if ($("xrp-held")) $("xrp-held").value = "";
  }
  renderAddrForms(kind);
}
function renderAddrForms(kind) {
  const isBtc = kind === "btc";
  const list = isBtc ? btcList : xrpList;
  const editing = isBtc ? btcEditId : xrpEditId;
  const title = $(isBtc ? "btc-form-title" : "xrp-form-title");
  const save = $(isBtc ? "btc-save" : "xrp-save");
  const cancel = $(isBtc ? "btc-form-cancel" : "xrp-form-cancel");
  if (title) {
    if (editing) title.textContent = isBtc ? "Edit this Bitcoin address" : "Edit this XRP address";
    else if (list.length) title.textContent = isBtc ? "Add another Bitcoin address" : "Add another XRP address";
    else title.textContent = isBtc ? "Add a Bitcoin address" : "Add an XRP address";
  }
  if (save) save.textContent = editing ? (isBtc ? "Save Bitcoin changes" : "Save XRP changes") : (isBtc ? "Save Bitcoin address" : "Save XRP address");
  if (cancel) cancel.hidden = !editing;
}
function paintAddrList(kind) {
  const isBtc = kind === "btc";
  const list = isBtc ? btcList : xrpList;
  const ul = $(isBtc ? "btc-list" : "xrp-list");
  if (!ul) return;
  ul.replaceChildren();
  ul.hidden = !list.length;
  for (const e of list) {
    const item = document.createElement("li");
    item.className = "sec-addr-item";
    const row = document.createElement("div");
    row.className = "sec-addr-row";
    const held = document.createElement("span");
    held.className = "held";
    held.textContent = (e.heldAt && String(e.heldAt).trim()) || "Not set";
    const code = document.createElement("code");
    code.textContent = shortAddr(e.address);
    code.title = e.address;
    code.dataset.full = e.address;
    code.dataset.short = shortAddr(e.address);
    code.addEventListener("click", () => {
      const open = code.dataset.open === "1";
      code.dataset.open = open ? "0" : "1";
      code.textContent = open ? code.dataset.short : code.dataset.full;
    });
    const copy = document.createElement("button");
    copy.type = "button"; copy.className = "btn-ghost"; copy.textContent = "Copy";
    copy.addEventListener("click", async () => {
      const ok = await copyText(e.address);
      copy.textContent = ok ? "Copied" : "Copy failed";
      if (ok) show("sec-info", "Address copied.");
      setTimeout(() => { copy.textContent = "Copy"; }, 1500);
    });
    row.append(held, code, copy);
    if (!isBtc && e.memo) {
      const mem = document.createElement("span");
      mem.textContent = "Memo " + e.memo;
      const cm = document.createElement("button");
      cm.type = "button"; cm.className = "btn-ghost"; cm.textContent = "Copy memo";
      cm.addEventListener("click", async () => {
        const ok = await copyText(e.memo);
        cm.textContent = ok ? "Copied" : "Copy failed";
        if (ok) show("sec-info", "Memo copied.");
        setTimeout(() => { cm.textContent = "Copy memo"; }, 1500);
      });
      row.append(mem, cm);
    }
    const edit = document.createElement("button");
    edit.type = "button"; edit.className = "btn-ghost"; edit.textContent = "Edit";
    edit.addEventListener("click", () => startEdit(kind, e));
    const rm = document.createElement("button");
    rm.type = "button"; rm.className = "btn-danger"; rm.textContent = "Remove";
    rm.addEventListener("click", () => removeAddr(kind, e));
    row.append(edit, rm);
    item.append(row);
    if (!isBtc && e.memo) {
      const note = document.createElement("p");
      note.className = "sec-addr-memo-note";
      note.textContent = "Always include memo " + e.memo + " when sending XRP to this address.";
      item.append(note);
    }
    ul.append(item);
  }
  renderAddrForms(kind);
}
function startEdit(kind, e) {
  const isBtc = kind === "btc";
  if (isBtc) {
    btcEditId = e.id;
    $("btc-input").value = e.address;
    $("btc-held").value = e.heldAt || "";
    show("btc-error", "");
  } else {
    xrpEditId = e.id;
    $("xrp-input").value = e.address;
    if ($("xrp-memo")) $("xrp-memo").value = e.memo || "";
    $("xrp-held").value = e.heldAt || "";
    show("xrp-error", "");
  }
  renderAddrForms(kind);
  $(isBtc ? "btc-form" : "xrp-form").scrollIntoView({ block: "start" });
}
async function loadBtcAddr() {
  try {
    const r = await fetch(API + "/wallet/btc?config=1&t=" + Date.now(), { headers: mfaHeaders(user.uid, await user.getIdToken()), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (r.ok) { btcList = addrRowsFrom(d); clearAddrForm("btc"); paintAddrList("btc"); }
  } catch { /* leave the form usable */ }
  if (location.hash === "#bitcoin") $("bitcoin").scrollIntoView({ block: "start" });
}
async function loadXrpAddr() {
  try {
    const r = await fetch(API + "/wallet/xrp?config=1&t=" + Date.now(), { headers: mfaHeaders(user.uid, await user.getIdToken()), cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (r.ok) { xrpList = addrRowsFrom(d); clearAddrForm("xrp"); paintAddrList("xrp"); }
  } catch { /* leave the form usable */ }
  if (location.hash === "#xrp") $("xrp").scrollIntoView({ block: "start" });
}
function btcLooksRight(a) {
  if (/^[a-km-zA-HJ-NP-Z1-9]{26,35}$/.test(a) && /^[13]/.test(a)) return { error: "btc_not_segwit" };
  if (!/^bc1[qp][0-9a-z]{38,60}$/i.test(a)) return { error: "invalid_btc_address" };
  return {};
}
function xrpMemoOk(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return { memo: "" };
  if (!/^\d+$/.test(s)) return { error: "invalid_xrp_memo" };
  if (s.length > 1 && s.startsWith("0")) { /* allow, canonicalized on the Worker */ }
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 4294967295) return { error: "invalid_xrp_memo" };
  return { memo: String(n) };
}
function xrpSplitInput(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return { address: "", memo: "" };
  const colon = /^(r[1-9A-HJ-NP-Za-km-z]+):(\d+)$/.exec(s);
  if (colon) return { address: colon[1], memo: colon[2] };
  const q = /^(r[1-9A-HJ-NP-Za-km-z]+)\?(.+)$/.exec(s);
  if (q) {
    try {
      const params = new URLSearchParams(q[2]);
      const dt = params.get("dt") || params.get("destinationTag") || params.get("destination_tag") || "";
      if (dt !== "") return { address: q[1], memo: dt };
    } catch { /* fall through */ }
  }
  return { address: s, memo: "" };
}
function xrpLooksRight(a) {
  const raw = String(a || "").trim();
  if (/^[XT][1-9A-HJ-NP-Za-km-z]{20,}$/.test(raw)) return { error: "xrp_xaddress" };
  const split = xrpSplitInput(raw);
  if (/^[XT][1-9A-HJ-NP-Za-km-z]{20,}$/.test(split.address)) return { error: "xrp_xaddress" };
  const m = xrpMemoOk(split.memo);
  if (m.error) return m;
  if (/[:?#]/.test(split.address) || /destination.?tag/i.test(split.address)) return { error: "invalid_xrp_address" };
  if (!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(split.address)) return { error: "invalid_xrp_address" };
  return { address: split.address, memo: m.memo || "" };
}
async function btcSave() {
  if (busy) return;
  clear(); show("btc-error", "");
  const address = ($("btc-input").value || "").trim();
  const heldAt = ($("btc-held") && $("btc-held").value || "").trim();
  if (!address) return show("btc-error", btcMsg("invalid_btc_address"));
  const c = btcLooksRight(address); if (c.error) return show("btc-error", btcMsg(c.error));
  busy = true;
  try {
    const body = { address, heldAt };
    if (btcEditId) body.id = btcEditId;
    const r = await withFresh("/wallet/btc/address", body);
    if (!r) return;
    if (!r.ok) return show("btc-error", btcMsg(r.data && r.data.error, r.data));
    const editing = !!btcEditId;
    btcList = addrRowsFrom(r.data);
    clearAddrForm("btc");
    paintAddrList("btc");
    show("sec-info", editing ? "Bitcoin address updated." : "Bitcoin address saved. Your dashboard Bitcoin card will show it.");
  } finally { busy = false; }
}
async function xrpSave() {
  if (busy) return;
  clear(); show("xrp-error", "");
  const raw = ($("xrp-input").value || "").trim();
  const heldAt = ($("xrp-held") && $("xrp-held").value || "").trim();
  let memoField = ($("xrp-memo") && $("xrp-memo").value || "").trim();
  const looks = xrpLooksRight(raw);
  if (looks.error) return show("xrp-error", xrpMsg(looks.error));
  if (!looks.address) return show("xrp-error", xrpMsg("invalid_xrp_address"));
  if (looks.memo && memoField && looks.memo !== String(Number(memoField))) return show("xrp-error", xrpMsg("xrp_memo_mismatch"));
  if (looks.memo && !memoField) { memoField = looks.memo; if ($("xrp-memo")) $("xrp-memo").value = looks.memo; }
  const m = xrpMemoOk(memoField); if (m.error) return show("xrp-error", xrpMsg(m.error));
  busy = true;
  try {
    const body = { address: looks.address, memo: m.memo, heldAt };
    if (xrpEditId) body.id = xrpEditId;
    const r = await withFresh("/wallet/xrp/address", body);
    if (!r) return;
    if (!r.ok) return show("xrp-error", xrpMsg(r.data && r.data.error, r.data));
    xrpList = addrRowsFrom(r.data);
    clearAddrForm("xrp");
    paintAddrList("xrp");
    show("sec-info", "XRP address saved. Your dashboard XRP card will show it.");
  } finally { busy = false; }
}
async function removeAddr(kind, e) {
  if (busy) return;
  const isBtc = kind === "btc";
  const label = (e.heldAt && String(e.heldAt).trim()) ? e.heldAt : shortAddr(e.address);
  if (!confirm("Remove the " + (isBtc ? "Bitcoin" : "XRP") + " address held at " + label + " from your dashboard?")) return;
  clear(); show(isBtc ? "btc-error" : "xrp-error", "");
  busy = true;
  try {
    const r = await withFresh(isBtc ? "/wallet/btc/address" : "/wallet/xrp/address", { id: e.id, address: null, remove: true });
    if (!r) return;
    if (!r.ok) return show(isBtc ? "btc-error" : "xrp-error", (isBtc ? btcMsg : xrpMsg)(r.data && r.data.error, r.data));
    if (isBtc) { btcList = addrRowsFrom(r.data); if (btcEditId === e.id) clearAddrForm("btc"); paintAddrList("btc"); }
    else { xrpList = addrRowsFrom(r.data); if (xrpEditId === e.id) clearAddrForm("xrp"); paintAddrList("xrp"); }
    show("sec-info", (isBtc ? "Bitcoin" : "XRP") + " address removed.");
  } finally { busy = false; }
}
$("btc-save").addEventListener("click", () => btcSave());
$("btc-input").addEventListener("keydown", (ev) => { if (ev.key === "Enter") $("btc-save").click(); });
if ($("btc-form-cancel")) $("btc-form-cancel").addEventListener("click", () => { show("btc-error", ""); clearAddrForm("btc"); });
$("xrp-save").addEventListener("click", () => xrpSave());
$("xrp-input").addEventListener("keydown", (ev) => { if (ev.key === "Enter") $("xrp-save").click(); });
if ($("xrp-memo")) $("xrp-memo").addEventListener("keydown", (ev) => { if (ev.key === "Enter") $("xrp-save").click(); });
if ($("xrp-form-cancel")) $("xrp-form-cancel").addEventListener("click", () => { show("xrp-error", ""); clearAddrForm("xrp"); });

const CBC_ERR = {
  coinbase_not_configured: "No Coinbase API key is saved in Cloudflare yet (CDP_API_KEY_ID and CDP_API_KEY_SECRET).",
  coinbase_key_invalid: "The Coinbase API key secret isn't in a format this dashboard can read.",
  coinbase_unreachable: "Couldn't reach Coinbase. Try again in a moment.",
  rate_limited: "Too many checks. Try again in a bit.",
  unauthorized: "Sign in again, then try once more.",
  network: "Network error. Try again.",
};
function cbcMsg(d) {
  const e = d && d.error;
  if (e === "coinbase_error") return "Coinbase rejected the request" + (d.code ? " (" + d.code + ")" : "") + ". Check the key, its secret, and its permissions in the Coinbase Developer Platform.";
  return CBC_ERR[e] || mfaMessage(e) || "Something went wrong (" + (e || "error") + ").";
}
const yn = (v) => (v === true ? "Yes" : v === false ? "No" : "Unknown");
function cbcUse(a) {
  const isBtc = a.currency === "BTC";
  clearAddrForm(isBtc ? "btc" : "xrp");
  const input = $(isBtc ? "btc-input" : "xrp-input"), held = $(isBtc ? "btc-held" : "xrp-held");
  input.value = a.address; held.value = "Coinbase";
  if (!isBtc && $("xrp-memo")) $("xrp-memo").value = a.destination_tag != null && a.destination_tag !== "" ? String(a.destination_tag) : "";
  clear(); show(isBtc ? "btc-error" : "xrp-error", "");
  show("sec-info", (isBtc ? "Bitcoin" : "XRP") + " address filled in at the top with Held at: Coinbase" + (!isBtc && a.destination_tag ? " and the destination tag" : "") + ". Press Save and enter your code to add it.");
  $(isBtc ? "btc-form" : "xrp-form").scrollIntoView({ block: "start" });
  input.focus({ preventScroll: true });
}
function cbcRenderAddrs(list, err) {
  const ul = $("cbc-addrs"); ul.replaceChildren();
  const note = $("cbc-addr-note");
  $("cbc-addrs-box").hidden = false;
  const notes = [];
  if (err) notes.push("Couldn't read all deposit addresses (" + String(err).slice(0, 60) + ").");
  for (const cur of ["BTC", "XRP"]) {
    const rows = list.filter((a) => a.currency === cur);
    if (!rows.length) { const li = document.createElement("li"); li.className = "cbc-none"; li.textContent = (cur === "BTC" ? "Bitcoin" : "XRP") + ": no deposit address is listed on this key's Coinbase account."; ul.append(li); continue; }
    for (const a of rows) {
      const li = document.createElement("li");
      const info = document.createElement("div"); info.className = "cbc-info";
      const t = document.createElement("b"); t.textContent = cur === "BTC" ? "Bitcoin" : "XRP";
      const net = document.createElement("span"); net.className = "cbc-net"; net.textContent = "Network: " + (a.network || "unknown");
      const code = document.createElement("code"); code.textContent = a.address;
      info.append(t, net, code);
      const tagged = a.destination_tag != null && String(a.destination_tag) !== "";
      if (tagged) { const tg = document.createElement("span"); tg.className = "cbc-net"; tg.textContent = "Destination tag: " + a.destination_tag; info.append(tg); }
      li.append(info);
      const btn = document.createElement("button"); btn.type = "button"; btn.className = "btn-ghost";
      const looks = cur === "BTC" ? btcLooksRight(a.address) : xrpLooksRight(a.address);
      if (looks.error) { btn.textContent = "Can't use"; btn.disabled = true; const w = document.createElement("p"); w.className = "sub"; w.textContent = cur === "BTC" ? btcMsg(looks.error) : xrpMsg(looks.error); info.append(w); }
      else {
        btn.textContent = "Use this address"; btn.addEventListener("click", () => cbcUse(a));
        if (tagged) {
          const w = document.createElement("p"); w.className = "sub";
          w.textContent = "This address needs a destination tag. We'll fill the Memo field too. Always include the memo when sending XRP, or the funds can be delayed or lost.";
          info.append(w);
        }
      }
      li.append(btn);
      ul.append(li);
    }
  }
  note.hidden = !notes.length; note.textContent = notes.join(" ");
}
async function cbcRun() {
  if (busy) return;
  clear(); show("cbc-error", ""); $("cbc-result").hidden = true;
  busy = true; $("cbc-run").disabled = true; $("cbc-run").textContent = "Checking…";
  try {
    let r, d = {};
    try { r = await fetch(API + "/coinbase/key-permissions?t=" + Date.now(), { headers: mfaHeaders(user.uid, await user.getIdToken()), cache: "no-store" }); d = await r.json().catch(() => ({})); }
    catch { return show("cbc-error", cbcMsg({ error: "network" })); }
    if (!r.ok) return show("cbc-error", cbcMsg(d));
    $("cbc-result").hidden = false;
    $("cbc-view").textContent = yn(d.can_view); $("cbc-trade").textContent = yn(d.can_trade); $("cbc-transfer").textContent = yn(d.can_transfer);
    for (const [id, v] of [["cbc-view", d.can_view], ["cbc-trade", d.can_trade], ["cbc-transfer", d.can_transfer]]) $(id).className = id === "cbc-view" ? (v === true ? "cbc-yes" : "cbc-no") : (v === true ? "cbc-warn" : "cbc-yes");
    $("cbc-warn").hidden = !(d.can_trade === true || d.can_transfer === true);
    if (d.can_view === true) cbcRenderAddrs(Array.isArray(d.addresses) ? d.addresses : [], d.addresses_error);
    else { $("cbc-addrs-box").hidden = true; show("cbc-error", "This key can't view your Coinbase accounts, so no addresses can be listed."); }
  } finally { busy = false; $("cbc-run").disabled = false; $("cbc-run").textContent = "Check Coinbase access"; }
}
$("cbc-run").addEventListener("click", cbcRun);


/* ------------------------------ profile photo ------------------------------ */
function setAvatarBusy(on) {
  if ($("avatar-change")) $("avatar-change").disabled = !!on;
  if ($("avatar-remove")) $("avatar-remove").disabled = !!on;
}
$("avatar-change").addEventListener("click", () => $("avatar-file").click());
$("avatar-file").addEventListener("change", async (ev) => {
  const file = ev.target.files && ev.target.files[0];
  ev.target.value = "";
  if (!file || !user) return;
  clear();
  setAvatarBusy(true);
  $("avatar-status").hidden = false;
  $("avatar-status").textContent = "Updating photo…";
  try {
    const blob = await prepareAvatarFile(file);
    const dataUrl = await putAvatar(user, blob);
    paintAvatar($("acct-avatar"), user, dataUrl);
    $("avatar-remove").hidden = false;
    $("avatar-status").hidden = true;
    show("sec-info", "Profile photo updated.");
  } catch (err) {
    $("avatar-status").hidden = true;
    show("sec-error", err && err.message ? err.message : "Couldn't update your photo. Please try again.");
  } finally {
    setAvatarBusy(false);
  }
});
$("avatar-remove").addEventListener("click", async () => {
  if (!user) return;
  clear();
  setAvatarBusy(true);
  $("avatar-status").hidden = false;
  $("avatar-status").textContent = "Removing photo…";
  try {
    await deleteAvatar(user);
    writeAvatarCache(user.uid, "");
    paintAvatar($("acct-avatar"), user, "");
    $("avatar-remove").hidden = true;
    $("avatar-status").hidden = true;
    show("sec-info", "Profile photo removed.");
  } catch (err) {
    $("avatar-status").hidden = true;
    show("sec-error", err && err.message ? err.message : "Couldn't remove your photo. Please try again.");
  } finally {
    setAvatarBusy(false);
  }
});
