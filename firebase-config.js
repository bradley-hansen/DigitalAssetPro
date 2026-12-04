// ---------------------------------------------------------------------------
// Firebase web-app configuration for DigitalAssetPro.io
//
// Replace every "PASTE_..." placeholder below with the values from
// Firebase console -> Project settings -> General -> Your apps -> Web app ->
// "SDK setup and configuration" -> Config.
//
// These values identify your Firebase project; they are NOT secret
// (security comes from Firebase Auth + Authorized domains), so it is normal
// to commit them to a public repo. Never put a service-account key or
// any private key in this file.
// ---------------------------------------------------------------------------
export const firebaseConfig = {
  apiKey: "PASTE_API_KEY",
  authDomain: "PASTE_PROJECT_ID.firebaseapp.com",
  projectId: "PASTE_PROJECT_ID",
  storageBucket: "PASTE_PROJECT_ID.firebasestorage.app",
  messagingSenderId: "PASTE_SENDER_ID",
  appId: "PASTE_APP_ID",
};

// True once the placeholders have been replaced.
export const isConfigured = !Object.values(firebaseConfig).some((v) =>
  String(v).includes("PASTE_")
);
