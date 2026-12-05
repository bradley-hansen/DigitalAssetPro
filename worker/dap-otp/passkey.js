// WebAuthn passkeys for DigitalAssetPro (dap-otp Worker). No external libraries:
// small CBOR + COSE parsing and WebCrypto signature checks (ES256 and RS256).
//
// rpID is always "digitalassetpro.io" (valid for https://digitalassetpro.io and https://www.digitalassetpro.io;
// www also 301-redirects to the apex on GitHub Pages).

export const RP_ID = "digitalassetpro.io";
export const RP_NAME = "DigitalAssetPro";
export const PASSKEY_ORIGINS = ["https://digitalassetpro.io", "https://www.digitalassetpro.io"];
const enc = new TextEncoder();
const dec = new TextDecoder();

/* ------------------------------ base64url ------------------------------ */
export function b64u(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}
export function b64uDec(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*={0,2}$/.test(s)) throw new Error("bad_b64");
  s = s.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
const eqBytes = (a, b) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a[i] ^ b[i]; return r === 0; };
export const randomChallenge = () => b64u(crypto.getRandomValues(new Uint8Array(32)));

/* ------------------------------ CBOR (subset: what WebAuthn uses) ------------------------------ */
export function cborDecode(bytes) {
  let pos = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  function len(info) {
    if (info < 24) return info;
    if (info === 24) return view.getUint8(pos++);
    if (info === 25) { const v = view.getUint16(pos); pos += 2; return v; }
    if (info === 26) { const v = view.getUint32(pos); pos += 4; return v; }
    if (info === 27) { const hi = view.getUint32(pos), lo = view.getUint32(pos + 4); pos += 8; const v = hi * 2 ** 32 + lo; if (!Number.isSafeInteger(v)) throw new Error("cbor_int"); return v; }
    throw new Error("cbor_indefinite");
  }
  function item(depth) {
    if (depth > 16) throw new Error("cbor_depth");
    if (pos >= bytes.length) throw new Error("cbor_eof");
    const ib = bytes[pos++], major = ib >> 5, info = ib & 31;
    switch (major) {
      case 0: return len(info);
      case 1: return -1 - len(info);
      case 2: { const n = len(info); if (pos + n > bytes.length) throw new Error("cbor_eof"); const v = bytes.slice(pos, pos + n); pos += n; return v; }
      case 3: { const n = len(info); if (pos + n > bytes.length) throw new Error("cbor_eof"); const v = dec.decode(bytes.subarray(pos, pos + n)); pos += n; return v; }
      case 4: { const n = len(info); const a = []; for (let i = 0; i < n; i++) a.push(item(depth + 1)); return a; }
      case 5: { const n = len(info); const m = new Map(); for (let i = 0; i < n; i++) { const k = item(depth + 1); m.set(k, item(depth + 1)); } return m; }
      case 6: len(info); return item(depth + 1); // tag: ignore
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        throw new Error("cbor_simple");
    }
    throw new Error("cbor_type");
  }
  const value = item(0);
  return { value, end: pos };
}

/* ------------------------------ authenticator data ------------------------------ */
export function parseAuthData(ad) {
  if (ad.length < 37) throw new Error("authdata_short");
  const flags = ad[32];
  const out = {
    rpIdHash: ad.slice(0, 32),
    flags,
    up: !!(flags & 0x01),
    uv: !!(flags & 0x04),
    be: !!(flags & 0x08),
    bs: !!(flags & 0x10),
    at: !!(flags & 0x40),
    signCount: new DataView(ad.buffer, ad.byteOffset + 33, 4).getUint32(0),
  };
  if (out.at) {
    if (ad.length < 55) throw new Error("authdata_short");
    out.aaguid = ad.slice(37, 53);
    const idLen = (ad[53] << 8) | ad[54];
    if (idLen > 1023 || ad.length < 55 + idLen) throw new Error("authdata_credid");
    out.credentialId = ad.slice(55, 55 + idLen);
    const rest = ad.subarray(55 + idLen);
    const { value, end } = cborDecode(rest);
    out.coseKey = value;
    out.coseKeyBytes = rest.slice(0, end);
  }
  return out;
}

// COSE key -> {alg, jwk}
export function coseToJwk(m) {
  if (!(m instanceof Map)) throw new Error("cose_type");
  const kty = m.get(1), alg = m.get(3);
  if (kty === 2 && alg === -7) {
    if (m.get(-1) !== 1) throw new Error("cose_curve");
    const x = m.get(-2), y = m.get(-3);
    if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) throw new Error("cose_ec");
    return { alg: -7, jwk: { kty: "EC", crv: "P-256", x: b64u(x), y: b64u(y), ext: true } };
  }
  if (kty === 3 && alg === -257) {
    const n = m.get(-1), e = m.get(-2);
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array) || n.length < 256) throw new Error("cose_rsa");
    return { alg: -257, jwk: { kty: "RSA", n: b64u(n), e: b64u(e), alg: "RS256", ext: true } };
  }
  throw new Error("cose_alg_unsupported");
}

// ASN.1 DER ECDSA signature -> raw r||s (64 bytes) for WebCrypto.
export function derToRaw(der) {
  let p = 0;
  if (der[p++] !== 0x30) throw new Error("der");
  let l = der[p++]; if (l & 0x80) p += l & 0x7f;
  const int = () => {
    if (der[p++] !== 0x02) throw new Error("der");
    let n = der[p++];
    let v = der.slice(p, p + n); p += n;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    if (v.length > 32) throw new Error("der");
    const out = new Uint8Array(32); out.set(v, 32 - v.length); return out;
  };
  return concat(int(), int());
}

export async function verifySignature(alg, jwk, signedData, sig) {
  if (alg === -7) {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(sig), signedData);
  }
  if (alg === -257) {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, signedData);
  }
  return false;
}

function checkClientData(clientDataBytes, type, challenge) {
  let cd;
  try { cd = JSON.parse(dec.decode(clientDataBytes)); } catch { throw new Error("clientdata"); }
  if (cd.type !== type) throw new Error("clientdata_type");
  if (cd.challenge !== challenge) throw new Error("challenge");
  if (!PASSKEY_ORIGINS.includes(cd.origin)) throw new Error("origin");
  if (cd.crossOrigin === true) throw new Error("cross_origin");
  return cd;
}

// Registration: returns the credential record to store.
export async function verifyRegistration({ clientDataJSON, attestationObject, challenge, requireUV = true }) {
  const cdBytes = b64uDec(clientDataJSON);
  checkClientData(cdBytes, "webauthn.create", challenge);
  const { value: att } = cborDecode(b64uDec(attestationObject));
  if (!(att instanceof Map) || !(att.get("authData") instanceof Uint8Array)) throw new Error("attestation");
  const ad = parseAuthData(att.get("authData"));
  if (!eqBytes(ad.rpIdHash, await sha256(enc.encode(RP_ID)))) throw new Error("rpid");
  if (!ad.up) throw new Error("user_presence");
  if (requireUV && !ad.uv) throw new Error("user_verification");
  if (!ad.at || !ad.credentialId) throw new Error("no_credential");
  const { alg, jwk } = coseToJwk(ad.coseKey);
  // Attestation statements are not checked (we request attestation "none").
  return { id: b64u(ad.credentialId), alg, jwk, signCount: ad.signCount, backedUp: ad.bs, aaguid: b64u(ad.aaguid) };
}

// Authentication: verifies an assertion against a stored credential. Returns {signCount, uv}.
export async function verifyAssertion({ clientDataJSON, authenticatorData, signature, challenge, cred, requireUV }) {
  const cdBytes = b64uDec(clientDataJSON);
  checkClientData(cdBytes, "webauthn.get", challenge);
  const adBytes = b64uDec(authenticatorData);
  const ad = parseAuthData(adBytes);
  if (!eqBytes(ad.rpIdHash, await sha256(enc.encode(RP_ID)))) throw new Error("rpid");
  if (!ad.up) throw new Error("user_presence");
  if (requireUV && !ad.uv) throw new Error("user_verification");
  const signed = concat(adBytes, await sha256(cdBytes));
  if (!(await verifySignature(cred.alg, cred.jwk, signed, b64uDec(signature)))) throw new Error("signature");
  // Counter: if either side counts, it must go up (cloned-authenticator check). Synced passkeys report 0.
  if ((ad.signCount !== 0 || cred.signCount !== 0) && ad.signCount <= cred.signCount) throw new Error("sign_count");
  return { signCount: ad.signCount, uv: ad.uv };
}

/* ------------------------------ Firebase custom token ------------------------------ */
// RS256 JWT signed with the service-account key; exchanged in the browser via signInWithCustomToken.
export async function mintCustomToken(serviceAccountJson, uid, nowSec = Math.floor(Date.now() / 1000)) {
  const sa = typeof serviceAccountJson === "string" ? JSON.parse(serviceAccountJson) : serviceAccountJson;
  if (!sa || !sa.client_email || !sa.private_key) throw new Error("service_account_invalid");
  const header = b64u(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64u(enc.encode(JSON.stringify({
    iss: sa.client_email,
    sub: sa.client_email,
    aud: "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit",
    iat: nowSec,
    exp: nowSec + 3600,
    uid,
    dap_passkey: true,
  })));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(`${header}.${claims}`)));
  return `${header}.${claims}.${b64u(sig)}`;
}
