// Coinbase Deposit + Buy & Sell dialog. The page never touches a Coinbase key: the Worker (POST /coinbase/session)
// builds the Coinbase session server-side and returns the pay.coinbase.com URL, which opens in a new tab.
// The browser only picks an asset/network from the Worker's own list; it never sends a destination address.
export function initCoinbase({ API, authHeaders, openSheet, closeSheet }) {
  const $ = (id) => document.getElementById(id);
  const row = $("cb-row");
  if (!row || !$("cb")) return { refresh() {} };
  const st = { mode: "deposit", status: null, busy: false, opener: null, checked: false };
  const NOT_CONNECTED = "Coinbase not connected yet";

  const say = (text, kind) => {
    const m = $("cb-msg");
    m.textContent = text || "";
    m.className = "small wd-msg" + (kind ? " " + kind : "");
    m.hidden = !text;
  };

  async function refresh() {
    try {
      const r = await fetch(API + "/coinbase/status", { headers: await authHeaders() });
      if (!r.ok) throw new Error("status " + r.status);
      st.status = await r.json();
    } catch { st.status = null; }
    st.checked = true;
    paint();
    return st.status;
  }

  const option = () => {
    const s = st.status;
    return s && (s.options || []).find((o) => o.id === $("cb-opt").value);
  };

  function paint() {
    const s = st.status;
    const connected = !!(s && s.configured);
    const off = !!(s && !s.configured);
    $("cb-hint").hidden = !off;
    for (const id of ["cb-deposit", "cb-buysell"]) $(id).title = off ? NOT_CONNECTED : "";
    const deposit = st.mode === "deposit";
    $("cb-title").textContent = deposit ? "Deposit" : "Buy & Sell";
    $("cb-sub").textContent = deposit ? "Move crypto from Coinbase to your wallet" : "Buy crypto on Coinbase";
    $("cb-tabs").hidden = deposit;
    $("cb-sell-note").hidden = deposit;
    $("cb-amt-wrap").hidden = deposit;
    $("cb-how").textContent = deposit
      ? "Coinbase opens in a new tab. Choose how much to send from your Coinbase balance. It lands in this wallet."
      : "Coinbase opens in a new tab so you can pay with your bank, card, or Coinbase balance. Coinbase handles the payment and ID checks. Card details never touch this site.";
    const banner = $("cb-banner");
    banner.hidden = !(off || (!s && st.checked));
    banner.textContent = off ? NOT_CONNECTED + ". Add the Coinbase API key to finish setup." : "Couldn't check the Coinbase connection. Close this and try again.";
    const sel = $("cb-opt");
    const keep = sel.value;
    sel.replaceChildren();
    for (const o of (s && s.options) || []) {
      const el = document.createElement("option");
      el.value = o.id; el.textContent = o.label + (o.ready ? "" : " (wallet not set up)"); el.disabled = !o.ready;
      sel.append(el);
    }
    if (keep && [...sel.options].some((x) => x.value === keep && !x.disabled)) sel.value = keep;
    else { const f = [...sel.options].find((x) => !x.disabled); if (f) sel.value = f.value; }
    const o = option();
    $("cb-to").textContent = o && o.to ? `Delivered to your dashboard wallet ${o.to} on ${o.network === "ethereum" ? "Ethereum" : o.network[0].toUpperCase() + o.network.slice(1)}.` : "";
    $("cb-opt-note").textContent = (o && o.note) || "";
    $("cb-opt-note").hidden = !(o && o.note);
    $("cb-go").disabled = st.busy || !connected || !o;
    $("cb-go").textContent = st.busy ? "Opening Coinbase…" : "Continue to Coinbase";
  }

  async function open(mode) {
    st.mode = mode; st.opener = document.activeElement;
    say("");
    openSheet("cb");
    paint();
    await refresh();
  }
  function close() {
    closeSheet("cb");
    const o = st.opener; if (o && o.focus) o.focus({ preventScroll: true });
  }

  async function go() {
    const o = option();
    if (!o || st.busy) return;
    const body = { mode: st.mode, option: o.id };
    if (st.mode === "buy") {
      const v = $("cb-amt").value.trim();
      if (v) body.amountUsd = v;
    }
    st.busy = true; say(""); paint();
    // Open the tab inside the click so popup blockers allow it; point it at Coinbase once the Worker answers.
    let tab = null;
    try { tab = window.open("", "_blank"); if (tab) tab.opener = null; } catch { tab = null; }
    try {
      const r = await fetch(API + "/coinbase/session", { method: "POST", headers: { ...(await authHeaders()), "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.url) {
        if (tab) tab.close();
        if (d.error === "coinbase_not_configured") { await refresh(); say(NOT_CONNECTED + ".", "err"); }
        else say(d.message || "Couldn't start Coinbase (" + (d.error || r.status) + ").", "err");
        return;
      }
      let ok = false;
      try { const u = new URL(d.url); ok = u.protocol === "https:" && u.hostname === "pay.coinbase.com"; } catch { ok = false; }
      if (!ok) { if (tab) tab.close(); say("Coinbase sent back an address this page doesn't trust. Nothing was opened.", "err"); return; }
      if (tab) { tab.location.href = d.url; say("Coinbase opened in a new tab. The link works once and expires in 5 minutes.", "ok"); }
      else {
        const m = $("cb-msg");
        m.className = "small wd-msg ok"; m.hidden = false; m.textContent = "Your browser blocked the new tab. ";
        const a = document.createElement("a"); a.href = d.url; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = "Open Coinbase";
        m.append(a);
      }
    } catch {
      if (tab) tab.close();
      say("Network error. Nothing was opened.", "err");
    } finally { st.busy = false; paint(); }
  }

  $("cb-deposit").addEventListener("click", () => open("deposit"));
  $("cb-buysell").addEventListener("click", () => open("buy"));
  $("cb-close").addEventListener("click", close);
  $("cb").addEventListener("click", (e) => { if (e.target === $("cb")) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("cb").hidden) close(); });
  $("cb-opt").addEventListener("change", paint);
  $("cb-go").addEventListener("click", go);
  refresh();
  return { refresh };
}
