// Security page: Google account (link / change / remove), account info,
// and custom two-factor switches (SMS via Twilio + authenticator app) backed by the dap-otp Worker.
import { watchUser, signOutUser } from "./auth.js?v=37";
import {
  googleInfo, canRemoveGoogle, methodsLabel, hasPassword, linkGoogle, finishLinkRedirect, unlinkGoogle,
  linkError, reauthWithPassword, reauthWithGoogle, normalizePhone,
} from "./account.js?v=37";
import { mfaApi, requireSecondFactor, getStatus, mfaMessage, passkeySupported, addPasskey, passkeySecondFactor, passkeyError, deviceLabel, clearDeviceToken } from "./twofa.js?v=37";

const $ = (id) => document.getElementById(id);
let user = null;
let status = null;
let busy = false;
let started = false;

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
    if (status.passkey && status.passkey.enabled && passkeySupported()) add("passkey", "Passkey");
    if (status.totp.enabled) add("totp", "Authenticator app");
    if (status.sms.enabled) add("sms", `Text message to ${status.sms.phone}`);
    add("recovery", "Recovery code");
    const sync = () => {
      $("code-send").hidden = sel.value !== "sms";
      $("code-input").value = "";
      $("code-input").closest(".field").hidden = sel.value === "passkey";
      $("code-ok").textContent = sel.value === "passkey" ? "Use passkey" : "Confirm";
    };
    sel.onchange = sync; sync();
    err("");
    dlg.hidden = false;
    $("code-input").focus();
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
