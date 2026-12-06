// Owner profile photo: GET / PUT / DELETE /account/avatar
// Firebase ID token + owner allowlist, same as /wallet/watchlist, but no 2FA.
// Bytes live in OTP_KV at acct:avatar:{uid} with {type, bytes, updated} metadata.

const MAX_BYTES = 200 * 1024;
const TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function contentType(raw) {
  const t = String(raw || "").split(";")[0].trim().toLowerCase();
  if (t === "image/jpg") return "image/jpeg";
  return TYPES.has(t) ? t : "";
}

function magicOk(bytes, type) {
  if (!bytes || bytes.length < 12) return false;
  if (type === "image/jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (type === "image/png") {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  if (type === "image/webp") {
    const ascii = (i, n) => String.fromCharCode(...bytes.subarray(i, i + n));
    return ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP";
  }
  return false;
}

export function createAvatar({ json, rateLimit }) {
  return {
    async handle(request, url, env, cors, auth) {
      const path = url.pathname.replace(/\/$/, "") || "/";
      if (path !== "/account/avatar") return json({ error: "not_found" }, 404, cors);
      const a = await auth.user(request);
      if (a.response) return a.response;
      const uid = String((a.payload && (a.payload.sub || a.payload.user_id)) || "");
      if (!uid) return json({ error: "unauthorized" }, 401, cors);
      const key = "acct:avatar:" + uid;

      if (request.method === "GET") {
        const got = await env.OTP_KV.getWithMetadata(key, "arrayBuffer");
        if (!got || !got.value || !got.value.byteLength) return json({ error: "not_found" }, 404, cors);
        const type = (got.metadata && got.metadata.type) || "image/jpeg";
        const headers = { ...cors, "Content-Type": type, "Cache-Control": "private, no-store, no-cache" };
        if (got.metadata && got.metadata.updated) headers["X-Avatar-Updated"] = String(got.metadata.updated);
        return new Response(got.value, { status: 200, headers });
      }

      if (request.method === "DELETE") {
        await env.OTP_KV.delete(key);
        return json({ ok: true }, 200, cors);
      }

      if (request.method === "PUT") {
        if (!(await rateLimit(env, "avatar:" + uid, 30, 3600))) return json({ error: "rate_limited" }, 429, cors);
        const type = contentType(request.headers.get("Content-Type"));
        if (!type) return json({ error: "invalid_type" }, 400, cors);
        const buf = await request.arrayBuffer();
        if (buf.byteLength > MAX_BYTES) return json({ error: "too_large" }, 413, cors);
        if (buf.byteLength < 24 || !magicOk(new Uint8Array(buf), type)) return json({ error: "invalid_image" }, 400, cors);
        await env.OTP_KV.put(key, buf, { metadata: { type, bytes: buf.byteLength, updated: Date.now() } });
        return json({ ok: true, type, bytes: buf.byteLength }, 200, cors);
      }

      return json({ error: "not_found" }, 404, cors);
    },
  };
}

export const _test = { contentType, magicOk, MAX_BYTES };
