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
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { firebaseConfig, isConfigured } from "./firebase-config.js";

export { isConfigured };

let auth = null;
if (isConfigured) {
  auth = getAuth(initializeApp(firebaseConfig));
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

export function signOutUser() {
  return signOut(requireAuth());
}

export function resetPassword(email) {
  return sendPasswordResetEmail(requireAuth(), email);
}

// Turn Firebase error codes into friendly messages.
export function friendlyError(err) {
  const code = (err && err.code) || "";
  switch (code) {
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
    default:
      return "Something went wrong. Please try again.";
  }
}
