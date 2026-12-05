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
import { getAuthInstance, friendlyError } from "./auth.js?v=32";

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
