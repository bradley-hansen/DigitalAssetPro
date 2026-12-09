// new-xrp-wallet.js — makes a brand-new "XRP Hot Wallet" (or, with --vault, the "XRP Vault") OFFLINE on your own PC.
// Run it yourself. It saves the XRP family seed (the secret) into a file in this folder and
// prints ONLY the public classic address (starts with r) and where the secret file was saved.
// The seed is never printed on screen. Key type: ed25519 (the xrpl library default; the seed starts with sEd).
// It does not change your EVM, Solana, or Bitcoin wallet.
//
// Windows, in your existing hot-wallet folder (Node.js LTS, including v26):
//   1. Open the Start menu, type  cmd  and open "Command Prompt".
//   2. Install the pinned package (one line; needs the internet just for this install):
//        cd %USERPROFILE%\hot-wallet
//        npm install xrpl@5.4.0
//   3. Save this file into that folder as  new-xrp-wallet.js
//   4. Unplug the network cable / turn Wi-Fi off (recommended), then run:
//        node new-xrp-wallet.js
//   5. The secret is saved as  xrp-hot-wallet-secret.txt  in that folder. Keep it private.
//      Send Grok Bot ONLY the public XRP address (starts with r).
//   6. Close the window, then type  cls  in any other open Command Prompt windows. Turn Wi-Fi back on.
//
// XRP Vault (a second, separate XRP wallet for long-term storage; not set up yet):
//        node new-xrp-wallet.js --vault
//   Same rules: the seed is saved ONLY in  xrp-vault-secret.txt  (never printed, never overwritten).
//   It never touches xrp-hot-wallet-secret.txt, and the hot-wallet run never touches the vault file.
//
// This script never makes a network call. It writes one file: xrp-hot-wallet-secret.txt (or xrp-vault-secret.txt with --vault).
// If that file already exists, it stops and changes nothing (your existing wallet is kept).
"use strict";

const fs = require("fs");
const path = require("path");

const INSTALL = "npm install xrpl@5.4.0";
// The two self-custody XRP wallets this script can make. Labels are used exactly as written.
const KINDS = {
  hot: { label: "XRP Hot Wallet", file: "xrp-hot-wallet-secret.txt", flag: "" },
  vault: { label: "XRP Vault", file: "xrp-vault-secret.txt", flag: " --vault" },
};
function pickKind(argv) {
  const extra = argv.filter((a) => a !== "--vault");
  if (extra.length) return null;
  return argv.includes("--vault") ? KINDS.vault : KINDS.hot;
}
const LABEL = KINDS.hot.label;
const SECRET_FILE = KINDS.hot.file;
const ALGORITHM = "ed25519";

function load(name, install) {
  try { return require(name); } catch {
    console.error("\n" + name + " is not installed here. In this folder run:\n  " + install + "\n");
    process.exit(1);
  }
}

// Classic address: r + 24 to 34 base58 characters.
const ADDRESS_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
// ed25519 family seed: sEd + 29 base58 characters.
const SEED_RE = /^sEd[1-9A-HJ-NP-Za-km-z]{28}$/; // total 31 chars

function makeWallet(Wallet) {
  if (!Wallet || typeof Wallet.generate !== "function") throw new Error("bad_library");
  const w = Wallet.generate(ALGORITHM); // secure OS random inside xrpl / ripple-keypairs
  const address = w && w.classicAddress;
  const seed = w && w.seed;
  if (!address || !ADDRESS_RE.test(address)) throw new Error("bad_address");
  if (!seed || !SEED_RE.test(seed)) throw new Error("bad_seed");
  // Internal check: the saved seed must give back the same public address.
  const again = Wallet.fromSeed(seed, { algorithm: ALGORITHM });
  if (!again || again.classicAddress !== address) throw new Error("seed_mismatch");
  return { address, seed };
}

function secretFileText(w, when, label = LABEL) {
  return [
    label + " — SECRET FILE",
    "Created: " + when,
    "Key type: ed25519",
    "",
    "Anyone who has the family seed below can take everything in this " + label + ".",
    "Never send it to anyone — not Grok Bot, not support, not a friend.",
    "Do not put it in Cloudflare. XRP sends are disabled, so no XRP secret is stored there.",
    "",
    "XRP family seed (secret):",
    w.seed,
    "",
    "Public XRP classic address (safe to share):",
    w.address,
    "",
  ].join("\r\n");
}

// Used only by the offline test harness with a mock xrpl library.
// Running the file normally never takes this path.
if (typeof module !== "undefined" && module.exports) module.exports = { makeWallet, secretFileText, pickKind, KINDS, SECRET_FILE, LABEL, ALGORITHM, INSTALL };

if (require.main !== module) return;

const kind = pickKind(process.argv.slice(2));
if (!kind) {
  console.error("\nUse  node new-xrp-wallet.js  for the XRP Hot Wallet, or  node new-xrp-wallet.js --vault  for the XRP Vault. Nothing was saved.\n");
  process.exit(1);
}
const KLABEL = kind.label;
const KFILE = kind.file;
const file = path.join(process.cwd(), KFILE);
if (fs.existsSync(file)) {
  console.error("\n" + KFILE + " already exists in this folder:\n  " + file + "\n");
  console.error("Nothing was changed. If that is your " + KLABEL + ", keep it.");
  console.error("To make a different " + KLABEL + ", move that file somewhere safe first, then run this again.\n");
  process.exit(1);
}

const xrpl = load("xrpl", INSTALL);
let w;
try {
  w = makeWallet(xrpl.Wallet);
} catch (e) {
  console.error("\nCould not make the " + KLABEL + " (" + ((e && e.message) || "error") + "). Nothing was saved.\n");
  process.exit(1);
}

try {
  // "wx" = create a new file only; never overwrite. mode 0o600 = only your user account can read it (Mac/Linux).
  fs.writeFileSync(file, secretFileText(w, new Date().toISOString(), KLABEL), { flag: "wx", mode: 0o600 });
} catch (e) {
  console.error("\nCould not save " + KFILE + " (" + ((e && e.code) || "error") + "). Nothing was saved.\n");
  process.exit(1);
}
w.seed = undefined;

const line = "=".repeat(74);
console.log("\n" + [
  line,
  "  " + KLABEL.toUpperCase() + " CREATED",
  "  * The secret (XRP family seed) was saved ONLY in this file:",
  "      " + file,
  "  * It was NOT printed on this screen. Keep that file private: no email, no chat, no cloud.",
  "  * Anyone who has that file can take everything in this " + KLABEL + ".",
  "  * Never send the file or the seed to anyone — not Grok Bot, not support, not a friend.",
  "  * Grok Bot only needs the PUBLIC XRP address (starts with r).",
  "  * Do not put the seed in Cloudflare. XRP sends are disabled, so no XRP secret is stored there.",
  kind === KINDS.vault ? "  * This is your VAULT: keep a backup copy of that file offline (for example a USB drive in a safe place)." : "  * This is a HOT wallet: keep only small amounts in it.",
  line,
].join("\n"));
console.log("\n  PUBLIC XRP ADDRESS (" + KLABEL + " — safe to share — send this one to Grok Bot):\n");
console.log("     " + w.address);
console.log("\n" + line);
console.log("  Next steps:");
console.log("   1. Send Grok Bot ONLY the public XRP address of your " + KLABEL + ": " + w.address);
console.log("   2. Activate it: the wallet is not active on the XRP Ledger until it holds at least 1 XRP");
console.log("      (the base reserve). 2 to 3 XRP is safer. The reserve stays locked and can't be sent out.");
console.log("   3. No destination tag is needed when you send from Coinbase to your own " + KLABEL + ".");
console.log("   4. Don't send ETH, BNB, Solana, Bitcoin or other coins to this XRP address.");
console.log("   5. Close this window when you're done.");
console.log(line + "\n");
