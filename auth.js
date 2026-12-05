// Shared Firebase Authentication helpers (Firebase JS SDK v10 from the CDN).
// Passwords are handled entirely by Firebase Auth; nothing is stored locally.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  sendPasswordResetEmail,
  updateProfile,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithCustomToken,
  signInWithRedirect,
  getRedirectResult,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { firebaseConfig, isConfigured } from "./firebase-config.js?v=33";

export { isConfigured };

let auth = null;
if (isConfigured) {
  auth = getAuth(initializeApp(firebaseConfig));
}

export function getAuthInstance() {
  return requireAuth();
}

function requireAuth() {
  if (!auth) {
    const err = new Error("not-configured");
    err.code = "app/not-configured";
    throw err;
  }
  return auth;
}

export function watchUser(callback) {
  if (!auth) {
    callback(null);
    return () => {};
  }
  return onAuthStateChanged(auth, callback);
}

export async function signUp(email, password, displayName) {
  const cred = await createUserWithEmailAndPassword(requireAuth(), email, password);
  if (displayName) {
    try { await updateProfile(cred.user, { displayName }); } catch (_) { /* non-fatal */ }
  }
  return cred.user;
}

export async function signIn(email, password) {
  const cred = await signInWithEmailAndPassword(requireAuth(), email, password);
  return cred.user;
}

// Passkey sign-in: the dap-otp Worker returns a Firebase custom token after verifying the passkey.
export async function signInWithCustom(token) {
  const cred = await signInWithCustomToken(requireAuth(), token);
  return cred.user;
}

// Google sign-in: popup first; fall back to a full-page redirect if the popup
// is blocked or unsupported (e.g. some in-app/mobile browsers).
export async function signInWithGoogle() {
  const a = requireAuth();
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  try {
    const cred = await signInWithPopup(a, provider);
    return cred.user;
  } catch (err) {
    if (["auth/popup-blocked", "auth/operation-not-supported-in-this-environment", "auth/web-storage-unsupported"].includes(err.code)) {
      await signInWithRedirect(a, provider);
      return null; // page navigates away
    }
    throw err;
  }
}

// Call on page load to finish a redirect-based Google sign-in.
export async function finishRedirectSignIn() {
  if (!auth) return null;
  const res = await getRedirectResult(auth);
  return res ? res.user : null;
}

export function signOutUser() {
  // Drop any custom 2FA session tokens (see twofa.js) with the Firebase session.
  try { Object.keys(sessionStorage).filter((k) => k.startsWith("dap_mfa:")).forEach((k) => sessionStorage.removeItem(k)); } catch (_) {}
  return signOut(requireAuth());
}

export function resetPassword(email) {
  return sendPasswordResetEmail(requireAuth(), email);
}

// Turn Firebase error codes into friendly messages.
export function friendlyError(err) {
  const code = String((err && err.code) || "");
  switch (code) {
    case "auth/admin-restricted-operation":
      return "This Google account isn't linked to a DigitalAssetPro account yet. Sign in with your email and password, then open Security and tap \"Link Google account\".";
    case "app/not-configured":
      return "Sign-in isn't set up yet. Add your Firebase config to firebase-config.js (see the README).";
    case "auth/email-already-in-use":
      return "An account with this email already exists. Try signing in instead.";
    case "auth/invalid-email":
      return "That email address doesn't look right.";
    case "auth/weak-password":
      return "Choose a stronger password (at least 8 characters).";
    case "auth/user-not-found":
    case "auth/wrong-password":
    case "auth/invalid-credential":
    case "auth/invalid-login-credentials":
      return "Incorrect email or password.";
    case "auth/user-disabled":
      return "This account has been disabled.";
    case "auth/too-many-requests":
      return "Too many attempts. Please wait a few minutes and try again.";
    case "auth/network-request-failed":
      return "Network problem. Check your connection and try again.";
    case "auth/operation-not-allowed":
      return "Email/password sign-in isn't enabled yet. Turn it on in Firebase console -> Authentication -> Sign-in method.";
    case "auth/unauthorized-domain":
      return "This domain isn't authorized. Add it in Firebase console -> Authentication -> Settings -> Authorized domains.";
    case "auth/invalid-api-key":
    case "auth/api-key-not-valid.-please-pass-a-valid-api-key.":
      return "The Firebase API key in firebase-config.js is not valid.";
    case "auth/multi-factor-auth-required":
      return "Enter your two-factor code to finish signing in.";
    case "auth/invalid-verification-code":
    case "auth/invalid-totp-code":
      return "That code isn't right. Check it and try again.";
    case "auth/code-expired":
      return "That code expired. Request a new one.";
    case "auth/requires-recent-login":
      return "For security, sign out and sign back in, then try again.";
    case "auth/unverified-email":
      return "Verify your email address first, then try again.";
    case "auth/invalid-phone-number":
      return "Enter the phone number in international format, e.g. +15551234567.";
    case "auth/captcha-check-failed":
      return "The reCAPTCHA check failed. Reload the page and try again.";
    case "auth/quota-exceeded":
      return "SMS quota exceeded. Try again later or use an authenticator app.";
    case "auth/popup-closed-by-user":
    case "auth/cancelled-popup-request":
    case "auth/user-cancelled":
      return "Google sign-in was cancelled.";
    case "auth/account-exists-with-different-credential":
      return "An account already exists with this email using a different sign-in method. Sign in with email and password instead.";
    case "auth/popup-blocked":
      return "Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again.";
    default:
      return "Something went wrong. Please try again.";
  }
}
