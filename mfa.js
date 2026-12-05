// Two-factor (MFA) helpers: enrollment (TOTP + SMS) and sign-in resolution.
// Requires Firebase Authentication with Identity Platform (see README).
import {
  multiFactor,
  getMultiFactorResolver,
  TotpMultiFactorGenerator,
  PhoneMultiFactorGenerator,
  PhoneAuthProvider,
  RecaptchaVerifier,
  sendEmailVerification,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { getAuthInstance, friendlyError } from "./auth.js?v=6";

export const MFA_UPGRADE_MSG = "Two-factor isn't enabled for this project yet. It needs the Identity Platform upgrade (Blaze plan) in Firebase console → Authentication → Settings, then SMS / authenticator MFA turned on.";

// Map MFA-related errors; anything that means "MFA/Identity Platform not enabled"
// gets the upgrade message.
export function mfaError(err) {
  const code = (err && err.code) || "";
  const text = ((err && err.message) || "").toUpperCase();
  if (
    code === "auth/operation-not-allowed" ||
    code === "auth/admin-restricted-operation" ||
    /IDENTITY.?PLATFORM|MFA|MULTI.?FACTOR|TOTP|NOT.?ENABLED|BILLING/.test(code.toUpperCase()) ||
    (code === "auth/internal-error" && /MFA|TOTP|MULTI|NOT.?ENABLED|IDENTITY/.test(text))
  ) {
    return MFA_UPGRADE_MSG;
  }
  return friendlyError(err);
}

/* ------------------------- reCAPTCHA (SMS only) ------------------------- */
let verifier = null;
export function getRecaptcha(containerId) {
  if (!verifier) {
    verifier = new RecaptchaVerifier(getAuthInstance(), containerId, { size: "invisible" });
  }
  return verifier;
}
export function resetRecaptcha() {
  if (verifier) { try { verifier.clear(); } catch (_) {} verifier = null; }
}

/* ------------------------------ enrollment ------------------------------ */
export function listFactors(user) {
  return multiFactor(user).enrolledFactors;
}

export function sendVerification(user) {
  return sendEmailVerification(user);
}

export async function startTotpEnrollment(user) {
  const session = await multiFactor(user).getSession();
  const secret = await TotpMultiFactorGenerator.generateSecret(session);
  const qrUrl = secret.generateQrCodeUrl(user.email || "user", "DigitalAssetPro");
  return { secret, qrUrl, key: secret.secretKey };
}

export async function finishTotpEnrollment(user, secret, code, name = "Authenticator app") {
  const assertion = TotpMultiFactorGenerator.assertionForEnrollment(secret, code);
  await multiFactor(user).enroll(assertion, name);
}

export async function startSmsEnrollment(user, phoneNumber, recaptchaContainerId) {
  const session = await multiFactor(user).getSession();
  const provider = new PhoneAuthProvider(getAuthInstance());
  try {
    return await provider.verifyPhoneNumber({ phoneNumber, session }, getRecaptcha(recaptchaContainerId));
  } catch (err) {
    resetRecaptcha();
    throw err;
  }
}

export async function finishSmsEnrollment(user, verificationId, code, name = "Phone") {
  const cred = PhoneAuthProvider.credential(verificationId, code);
  await multiFactor(user).enroll(PhoneMultiFactorGenerator.assertion(cred), name);
}

export function unenroll(user, factor) {
  return multiFactor(user).unenroll(factor);
}

/* --------------------------- sign-in resolution --------------------------- */
export function getResolver(err) {
  return getMultiFactorResolver(getAuthInstance(), err);
}

export function factorLabel(hint) {
  if (hint.factorId === TotpMultiFactorGenerator.FACTOR_ID) return `Authenticator app${hint.displayName ? " (" + hint.displayName + ")" : ""}`;
  if (hint.factorId === PhoneMultiFactorGenerator.FACTOR_ID) return `SMS to ${hint.phoneNumber || "your phone"}`;
  return hint.displayName || hint.factorId;
}

export function isPhone(hint) { return hint.factorId === PhoneMultiFactorGenerator.FACTOR_ID; }

export async function sendSignInSms(resolver, hint, recaptchaContainerId) {
  const provider = new PhoneAuthProvider(getAuthInstance());
  try {
    return await provider.verifyPhoneNumber({ multiFactorHint: hint, session: resolver.session }, getRecaptcha(recaptchaContainerId));
  } catch (err) {
    resetRecaptcha();
    throw err;
  }
}

export async function resolveSignIn(resolver, hint, code, verificationId) {
  let assertion;
  if (isPhone(hint)) {
    assertion = PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(verificationId, code));
  } else {
    assertion = TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code);
  }
  const cred = await resolver.resolveSignIn(assertion);
  return cred.user;
}
