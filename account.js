// Account helpers: linked Google account (link / unlink), re-authentication,
// and friendly error messages for linking.
import {
  GoogleAuthProvider,
  EmailAuthProvider,
  linkWithPopup,
  linkWithRedirect,
  getRedirectResult,
  unlink,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { getAuthInstance, friendlyError } from "./auth.js?v=50";
import { API } from "./twofa.js?v=50";

/* ------------------------------ providers ------------------------------ */
export function googleInfo(user) {
  const p = user.providerData.find((x) => x.providerId === "google.com");
  return p ? { email: p.email || "", name: p.displayName || "", uid: p.uid } : null;
}
export const hasPassword = (user) => user.providerData.some((p) => p.providerId === "password");
// "phone" is only a verified contact number, not a way to sign in here.
export function signInMethods(user) {
  return user.providerData.filter((p) => p.providerId === "password" || p.providerId === "google.com").map((p) => p.providerId);
}
export function methodsLabel(user) {
  const m = signInMethods(user).map((id) => (id === "password" ? "Email & password" : "Google"));
  return m.length ? m.join(" + ") : "—";
}
export const canRemoveGoogle = (user) => signInMethods(user).some((m) => m !== "google.com");

function googleProvider() {
  const p = new GoogleAuthProvider();
  p.setCustomParameters({ prompt: "select_account" });
  return p;
}

/* ------------------------------ link / unlink ------------------------------ */
export async function linkGoogle(user) {
  try {
    await linkWithPopup(user, googleProvider());
  } catch (err) {
    if (["auth/popup-blocked", "auth/operation-not-supported-in-this-environment", "auth/web-storage-unsupported"].includes(err.code)) {
      await linkWithRedirect(user, googleProvider()); // page navigates away
      return;
    }
    throw err;
  }
}
export async function finishLinkRedirect() {
  const res = await getRedirectResult(getAuthInstance());
  return res ? res.user : null;
}
export async function unlinkGoogle(user) {
  if (!canRemoveGoogle(user)) {
    const e = new Error("last-method"); e.code = "app/last-sign-in-method"; throw e;
  }
  await unlink(user, "google.com");
}

/* ------------------------------ errors ------------------------------ */
export function linkError(err) {
  const code = String((err && err.code) || "");
  switch (code) {
    case "auth/credential-already-in-use":
      return "That Google account is already linked to a different DigitalAssetPro account. Choose another Google account, or sign in to the other account and remove it there first.";
    case "auth/email-already-in-use":
    case "auth/account-exists-with-different-credential":
      return "That Google address is already used by another DigitalAssetPro login. Choose a different Google account, or sign in to that other account instead.";
    case "auth/provider-already-linked":
      return "A Google account is already linked. Use Change to switch to a different one.";
    case "auth/popup-closed-by-user":
    case "auth/cancelled-popup-request":
    case "auth/user-cancelled":
      return "Google window closed. No changes were made.";
    case "auth/popup-blocked":
      return "Your browser blocked the Google window. Allow pop-ups for this site and try again.";
    case "auth/no-such-provider":
      return "No Google account is linked, so there's nothing to remove.";
    case "auth/unauthorized-domain":
      return "This domain isn't authorized for Google sign-in in Firebase. Add it under Authentication → Settings → Authorized domains.";
    case "app/last-sign-in-method":
      return "You can't remove your only sign-in method. Keep an email-and-password login (or link another method) first.";
    case "app/reauth-cancelled":
      return "Cancelled. No changes were made.";
    default:
      return friendlyError(err);
  }
}

/* ------------------------------ re-authentication ------------------------------ */
// Firebase asks for a fresh sign-in (< ~5 min) for sensitive changes.
export async function isRecent(user, maxMs = 4 * 60 * 1000) {
  const t = await user.getIdTokenResult();
  const at = Date.parse(t.authTime);
  return Number.isFinite(at) && Date.now() - at < maxMs;
}
export const reauthWithPassword = (user, password) =>
  reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
export const reauthWithGoogle = (user) => reauthenticateWithPopup(user, googleProvider());

// "+1" default for 10-digit US numbers, same rule as sign-up.
export function normalizePhone(raw) {
  let p = String(raw || "").replace(/[\s().-]/g, "");
  if (/^\d{10}$/.test(p)) p = "+1" + p;
  else if (/^1\d{10}$/.test(p)) p = "+" + p;
  return /^\+\d{8,15}$/.test(p) ? p : null;
}


/* ------------------------------ profile photo ------------------------------ */
const AVATAR_MAX = 200 * 1024;
const cacheKey = (uid) => "dap.avatar:" + uid;

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ""));
    r.onerror = () => reject(new Error("Couldn't read that image."));
    r.readAsDataURL(blob);
  });
}

export function avatarInitial(user) {
  const label = (user && (user.displayName || user.email)) || "Account";
  return (label.trim().charAt(0) || "?").toUpperCase();
}

export function readAvatarCache(uid) {
  try {
    const v = JSON.parse(localStorage.getItem(cacheKey(uid)) || "null");
    if (v && typeof v.dataUrl === "string" && v.dataUrl.startsWith("data:image/")) return v.dataUrl;
  } catch (_) {}
  return "";
}

export function writeAvatarCache(uid, dataUrl) {
  try {
    if (dataUrl) localStorage.setItem(cacheKey(uid), JSON.stringify({ dataUrl, t: Date.now() }));
    else localStorage.removeItem(cacheKey(uid));
  } catch (_) {}
}

export function paintAvatar(el, user, dataUrl) {
  if (!el) return;
  if (dataUrl) {
    el.classList.add("has-photo");
    const img = document.createElement("img");
    img.alt = "";
    img.src = dataUrl;
    el.replaceChildren(img);
  } else {
    el.classList.remove("has-photo");
    el.textContent = avatarInitial(user);
  }
}

async function avatarHeaders(user, extra) {
  const headers = { Authorization: "Bearer " + await user.getIdToken() };
  return extra ? Object.assign(headers, extra) : headers;
}

export async function loadAvatar(user, els) {
  const list = (Array.isArray(els) ? els : [els]).filter(Boolean);
  const cached = readAvatarCache(user.uid);
  list.forEach((el) => paintAvatar(el, user, cached));
  try {
    const r = await fetch(API + "/account/avatar?t=" + Date.now(), { headers: await avatarHeaders(user), cache: "no-store" });
    if (r.status === 401) return cached;
    if (r.status === 404) {
      writeAvatarCache(user.uid, "");
      list.forEach((el) => paintAvatar(el, user, ""));
      return "";
    }
    if (!r.ok) return cached;
    const dataUrl = await blobToDataUrl(await r.blob());
    if (!dataUrl.startsWith("data:image/")) return cached;
    writeAvatarCache(user.uid, dataUrl);
    list.forEach((el) => paintAvatar(el, user, dataUrl));
    return dataUrl;
  } catch (_) {
    return cached;
  }
}

async function rasterize(file) {
  try {
    if (typeof createImageBitmap === "function") {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    }
  } catch (_) {}
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("Couldn't read that image."));
      i.src = url;
    });
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function prepareAvatarFile(file) {
  const type = String((file && file.type) || "").toLowerCase();
  if (!file || !/^image\/(jpeg|jpg|png|webp)$/.test(type)) {
    const e = new Error("Please choose a JPG, PNG, or WebP image.");
    e.code = "app/avatar-type";
    throw e;
  }
  const src = await rasterize(file);
  try {
    const w = src.width, h = src.height;
    if (!w || !h) {
      const e = new Error("Couldn't read that image.");
      e.code = "app/avatar-type";
      throw e;
    }
    const s = Math.min(w, h);
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 256;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, (w - s) / 2, (h - s) / 2, s, s, 0, 0, 256, 256);
    const attempts = [["image/webp", 0.86], ["image/jpeg", 0.9], ["image/jpeg", 0.8], ["image/jpeg", 0.68], ["image/jpeg", 0.55]];
    for (const [mime, q] of attempts) {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, mime, q));
      if (blob && blob.size && blob.size <= AVATAR_MAX) return blob;
    }
    const e = new Error("That photo is still too large after shrinking. Try a simpler image.");
    e.code = "app/avatar-size";
    throw e;
  } finally {
    if (src && typeof src.close === "function") src.close();
  }
}

function avatarError(err, data) {
  const code = (data && data.error) || (err && err.code) || "";
  if (code === "app/avatar-type" || code === "invalid_type" || code === "invalid_image") {
    return (err && err.message) || "Please choose a JPG, PNG, or WebP image.";
  }
  if (code === "app/avatar-size" || code === "too_large") return (err && err.message) || "That photo is too large. Please use a smaller image.";
  if (code === "rate_limited") return "Too many photo updates. Please wait a bit and try again.";
  if (code === "unauthorized") return "Please sign in again, then try changing your photo.";
  if (err && err.message && String(err.message).startsWith("Please")) return err.message;
  return "Couldn't update your photo. Please try again.";
}

export async function putAvatar(user, blob) {
  let r;
  try {
    r = await fetch(API + "/account/avatar", {
      method: "PUT",
      headers: await avatarHeaders(user, { "Content-Type": blob.type || "image/jpeg" }),
      body: blob,
    });
  } catch (err) {
    const e = new Error(avatarError(err)); e.code = "network"; throw e;
  }
  let data = {};
  try { data = await r.json(); } catch (_) {}
  if (!r.ok) {
    const e = new Error(avatarError(null, data)); e.code = data.error || String(r.status); throw e;
  }
  const dataUrl = await blobToDataUrl(blob);
  writeAvatarCache(user.uid, dataUrl);
  return dataUrl;
}

export async function deleteAvatar(user) {
  let r;
  try {
    r = await fetch(API + "/account/avatar", { method: "DELETE", headers: await avatarHeaders(user) });
  } catch (err) {
    const e = new Error(avatarError(err)); e.code = "network"; throw e;
  }
  if (r.status !== 200 && r.status !== 404) {
    let data = {};
    try { data = await r.json(); } catch (_) {}
    const e = new Error(avatarError(null, data)); e.code = data.error || String(r.status); throw e;
  }
  writeAvatarCache(user.uid, "");
}
