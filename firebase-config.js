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
  apiKey: "AIzaSyBkF1twcN5NmtTyjfGVx_R28X30jPiIshM",
  authDomain: "digitalassetpro.firebaseapp.com",
  projectId: "digitalassetpro",
  storageBucket: "digitalassetpro.firebasestorage.app",
  messagingSenderId: "803941952500",
  appId: "1:803941952500:web:da80e52403cefe2a35a7a1",
};

// True once the placeholders have been replaced.
export const isConfigured = !Object.values(firebaseConfig).some((v) =>
  String(v).includes("PASTE_")
);
