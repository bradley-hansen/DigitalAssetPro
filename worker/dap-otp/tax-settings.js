// Tax settings, CoinTracker import storage, and on-demand summary email.
// Owner session (Firebase + 2FA), same gate as GET /wallet. Never emails a client-supplied address.
// Paperless is a preference only: nothing is sent on a schedule.

const SETTINGS_KEY = "wallet:tax-settings";
const IMPORTS_KEY = "wallet:tax-imports";
const MAX_IMPORTS = 5000;
const MAX_CSV = 400000;

function canonMethod(m) {
  const s = String(m || "").toLowerCase();
  return s === "hifo" || s === "lifo" || s === "fifo" ? s : "fifo";
}

function validEmail(e) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || "").trim());
}

function ownerEmail(payload) {
  const e = String(payload && payload.email || "").trim().toLowerCase();
  if (!validEmail(e)) return "";
  if (payload && payload.email_verified === false) return "";
  return e;
}

function maskEmail(e) {
  const s = String(e || "");
  const at = s.indexOf("@");
  if (at < 1) return "";
  return s[0] + "•••" + s.slice(at);
}

async function loadSettings(env) {
  try {
    const s = JSON.parse((await env.OTP_KV.get(SETTINGS_KEY)) || "null") || {};
    return { costBasisMethod: canonMethod(s.costBasisMethod), paperless: !!s.paperless, updatedAt: s.updatedAt || null };
  } catch {
    return { costBasisMethod: "fifo", paperless: false, updatedAt: null };
  }
}

async function loadImports(env) {
  try {
    const s = JSON.parse((await env.OTP_KV.get(IMPORTS_KEY)) || "null") || {};
    const rows = Array.isArray(s.rows) ? s.rows : [];
    return { rows: rows.slice(0, MAX_IMPORTS), updatedAt: s.updatedAt || null };
  } catch {
    return { rows: [], updatedAt: null };
  }
}

function cleanImportRow(r) {
  if (!r || typeof r !== "object") return null;
  const at = String(r.at || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}T/.test(at)) return null;
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  const str = (v, n) => { const s = String(v || "").trim(); return s ? s.slice(0, n) : null; };
  return {
    id: str(r.id, 80) || ("ct:" + at),
    at,
    source: "imported",
    recvQty: num(r.recvQty), recvCur: str(r.recvCur, 16),
    sentQty: num(r.sentQty), sentCur: str(r.sentCur, 16),
    feeQty: num(r.feeQty), feeCur: str(r.feeCur, 16),
    tag: str(r.tag, 40) || "",
  };
}

export function createTaxRoutes({ json, rateLimit }) {
  async function handle(request, url, env, cors, auth) {
    const a = await auth.user(request);
    if (a.response) return a.response;
    const path = url.pathname.replace(/\/$/, "");
    const corsNs = { ...cors, "Cache-Control": "private, no-store, no-cache" };

    if (path === "/wallet/taxes/settings") {
      if (request.method === "GET") return json(await loadSettings(env), 200, corsNs);
      if (request.method !== "POST") return json({ error: "not_found" }, 404, cors);
      if (!(await rateLimit(env, "tax-settings:" + a.payload.sub, 60, 3600))) return json({ error: "rate_limited" }, 429, cors);
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const cur = await loadSettings(env);
      const next = {
        costBasisMethod: body.costBasisMethod != null ? canonMethod(body.costBasisMethod) : cur.costBasisMethod,
        paperless: body.paperless != null ? !!body.paperless : cur.paperless,
        updatedAt: new Date().toISOString(),
      };
      await env.OTP_KV.put(SETTINGS_KEY, JSON.stringify(next));
      return json({ ok: true, ...next }, 200, corsNs);
    }

    if (path === "/wallet/taxes/imports") {
      if (request.method === "GET") return json(await loadImports(env), 200, corsNs);
      if (request.method !== "POST") return json({ error: "not_found" }, 404, cors);
      if (!(await rateLimit(env, "tax-imports:" + a.payload.sub, 30, 3600))) return json({ error: "rate_limited" }, 429, cors);
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const incoming = Array.isArray(body.rows) ? body.rows : [];
      if (incoming.length > MAX_IMPORTS) return json({ error: "too_many_rows", max: MAX_IMPORTS }, 400, cors);
      const rows = [];
      for (const r of incoming) {
        const clean = cleanImportRow(r);
        if (clean) rows.push(clean);
      }
      const rec = { rows, updatedAt: new Date().toISOString() };
      await env.OTP_KV.put(IMPORTS_KEY, JSON.stringify(rec));
      return json({ ok: true, ...rec }, 200, corsNs);
    }

    if (path === "/wallet/taxes/email") {
      if (request.method !== "POST") return json({ error: "not_found" }, 404, cors);
      if (!(await rateLimit(env, "tax-email:" + a.payload.sub, 5, 3600))) return json({ error: "rate_limited" }, 429, cors);
      if (!env.DAP_RESEND_API_KEY || !env.FROM_EMAIL) return json({ error: "email_setup" }, 503, cors);
      const email = ownerEmail(a.payload);
      if (!email) return json({ error: "email_not_configured" }, 400, cors);
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const year = Number(body.year);
      if (!Number.isFinite(year) || year < 2000 || year > 2100) return json({ error: "invalid_year" }, 400, cors);
      const csv = String(body.csv || "");
      if (!csv || csv.length > MAX_CSV) return json({ error: "invalid_csv" }, 400, cors);
      if (!/^[\s\S]*Date \(ET\)/.test(csv) || /\0/.test(csv)) return json({ error: "invalid_csv" }, 400, cors);
      const period = String(body.period || year);
      const subject = "Your DigitalAssetPro Wallet tax summary for " + year;
      const text = "Here is your DigitalAssetPro Wallet tax summary for " + year + " (period: " + period + ").\n\n"
        + "This is not an IRS form and not tax advice. Sales in your Robinhood MCP account (••6892) are on your Robinhood 1099, so they are not included.\n\n"
        + "This email was sent because you asked for it on the Taxes page. Nothing is sent on a schedule.\n";
      const html = "<div style='font-family:Arial,sans-serif;font-size:15px;color:#111'><p>Here is your DigitalAssetPro Wallet tax summary for <b>" + year + "</b>.</p>"
        + "<p>This is not an IRS form and not tax advice. Sales in your Robinhood MCP account (••6892) are on your Robinhood 1099, so they are not included.</p>"
        + "<p>This email was sent because you asked for it on the Taxes page. Nothing is sent on a schedule.</p></div>";
      const filename = "digitalassetpro-wallet-tax-summary-" + year + ".csv";
      let b64;
      try {
        const bytes = new TextEncoder().encode(csv);
        let bin = "";
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        b64 = btoa(bin);
      } catch { return json({ error: "invalid_csv" }, 400, cors); }
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: "Bearer " + env.DAP_RESEND_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: env.FROM_EMAIL,
          to: [email],
          subject,
          text,
          html,
          attachments: [{ filename, content: b64 }],
        }),
      });
      if (!res.ok) {
        console.error("resend tax", res.status);
        return json({ error: "email_send_failed" }, 502, cors);
      }
      return json({ ok: true, to: maskEmail(email), year }, 200, corsNs);
    }

    return json({ error: "not_found" }, 404, cors);
  }
  return { handle };
}
