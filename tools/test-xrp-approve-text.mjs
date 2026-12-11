// Pulls apMsg + its tables out of dashboard.js and checks no raw code reaches the screen.
import fs from "fs";
const src = fs.readFileSync(new URL("../dashboard.js", import.meta.url), "utf8");
const grab = (start, endRe) => { const i = src.indexOf(start); const rest = src.slice(i); const m = rest.search(endRe); return rest.slice(0, m); };
const code = [grab("const AP_ERR = {", /\n};\n/) + "\n};", grab("// Never show a raw code on screen", /\n};\n/) + "\n};", grab("function xrpProblemText(p) {", /\nconst SEND_CHAIN_KEYS/), grab("const WALLET_ERR = {", /\n};\n/) + "\n};"].join("\n");
const f = new Function("money", "fmtLeft", "nowMs", code + "\nreturn apMsg;");
const apMsg = f((n) => "$" + Number(n).toFixed(2), () => "1h", () => Date.now());
const cases = [["xrp_fee_too_high", { error: "xrp_fee_too_high", problems: [{ error: "xrp_fee_too_high", feeXrp: 0.012641 }] }],
  ["insufficient_xrp_reserve", { error: "insufficient_xrp_reserve", problems: [{ error: "insufficient_xrp_reserve", haveXrp: 1.5, keepXrp: 1.01, reserveXrp: 1, maxXrp: 0.49 }] }],
  ["xrp_destination_not_activated", { problems: [{ error: "xrp_destination_not_activated", minXrp: 1 }] }], ["xrp_key_missing", {}], ["quote_unavailable", {}], ["invalid_code", {}],
  ["some_new_code", {}], ["wallet_not_set_up", {}], ["recipient_not_allowlisted", {}]];
let bad = 0;
for (const [e, fo] of cases) { const t = apMsg(e, fo); const raw = /[a-z]+_[a-z_]+/.test(t.replace("XRP_WALLET_SEED", "").replace("dap-otp", "")) || /undefined/.test(t); console.log(raw ? "FAIL" : "ok  ", e, "->", t); if (raw) bad++; }
console.log(bad ? bad + " FAILED" : "apMsg: no raw codes, all plain");
process.exit(bad ? 1 : 0);
