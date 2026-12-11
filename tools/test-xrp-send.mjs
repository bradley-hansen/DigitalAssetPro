// Mock-only checks for worker/dap-otp/xrpsend.js (no network, no real secrets):  node tools/test-xrp-send.mjs
// Seeds below are the PUBLIC example seeds from the XRPL documentation (no funds). Reference values (address, public key,
// signing bytes, signed blob, hash) were produced by the official xrpl.js library (ripple-keypairs / ripple-binary-codec).
import assert from "node:assert";
import * as x from "../worker/dap-otp/xrpsend.js";
import { XRP_HOT_ADDRESS, XRP_VAULT_ADDRESS, classifyXrpAddress, resetXrpMemo } from "../worker/dap-otp/xrp.js";
import { approvalFields } from "../worker/dap-otp/approval-core.js";
x._setSleepForTests(async () => {});
const REF = {
 "sn259rEFXrQrWyx3Q7XneWcwV6dfL": {
  "address": "rJrRMgiRgrU6hDF4pgu5DXQdWyPbY35ErN",
  "publicKey": "0203F2D90BC50012EC7CB20B07A1B818D6863636FB1E945D17449092CFB5495E1E",
  "unsignedForSigning": "53545800120000220000000024000000072E00003039201B067DF6256140000000000F424068400000000000000C73210203F2D90BC50012EC7CB20B07A1B818D6863636FB1E945D17449092CFB5495E1E8114BA8E78626EE42C41B46D46C3048DF3A1C3C8707283146BB43BC7D8C89C00DFC701A333FE4BCF64C0117E",
  "blob": "120000220000000024000000072E00003039201B067DF6256140000000000F424068400000000000000C73210203F2D90BC50012EC7CB20B07A1B818D6863636FB1E945D17449092CFB5495E1E7446304402206C22D34E224D7C18CAB0E4268B8C3B54D7237E7BB96F5F6203D7145138A3645C02207249012DCAD6EC8EC907D8774A1B55B01579EA40BA5DDE7D338019579632F45D8114BA8E78626EE42C41B46D46C3048DF3A1C3C8707283146BB43BC7D8C89C00DFC701A333FE4BCF64C0117E",
  "hash": "CF87DFA7F1FFC850CD9A78FD46597803D9C785979131F188BA40BF3B7AB9108B"
 },
 "sEdSKaCy2JT7JaM7v95H9SxkhP9wS2r": {
  "address": "rLUEXYuLiQptky37CqLcm9USQpPiz5rkpD",
  "publicKey": "ED01FA53FA5A7E77798F882ECE20B1ABC00BB358A9E55A202D0D0676BD0CE37A63",
  "unsignedForSigning": "53545800120000220000000024000000072E00003039201B067DF6256140000000000F424068400000000000000C7321ED01FA53FA5A7E77798F882ECE20B1ABC00BB358A9E55A202D0D0676BD0CE37A638114D28B177E48D9A8D057E70F7E464B498367281B9883146BB43BC7D8C89C00DFC701A333FE4BCF64C0117E",
  "blob": "120000220000000024000000072E00003039201B067DF6256140000000000F424068400000000000000C7321ED01FA53FA5A7E77798F882ECE20B1ABC00BB358A9E55A202D0D0676BD0CE37A637440C9EE515356BD82B2F3E4A117669C720D04E7AE2DA801A1FECAA68BB3CE6C1517E58CB4659BAA9EDDB72A8DEC6B58872EAB7DD6657B18A5DF5F1E7414BC30710F8114D28B177E48D9A8D057E70F7E464B498367281B9883146BB43BC7D8C89C00DFC701A333FE4BCF64C0117E",
  "hash": "238ACB6666166ADB4CE4AB2F13CA8340E33769C128ECEFB882A13BA76C6AD2B2"
 }
};
const SECP = "sn259rEFXrQrWyx3Q7XneWcwV6dfL", ED = "sEdSKaCy2JT7JaM7v95H9SxkhP9wS2r";
const hex = (b) => Buffer.from(b).toString("hex").toUpperCase();
let n = 0; const ok = (name) => { n++; console.log("ok", n, name); };

// RIPEMD-160 known vectors
assert.strictEqual(Buffer.from(x.ripemd160(new Uint8Array())).toString("hex"), "9c1185a5c5e9fc54612808977ee8f548b2258d31");
assert.strictEqual(Buffer.from(x.ripemd160(new TextEncoder().encode("abc"))).toString("hex"), "8eb208f7e05d987a9b044a8e98c6b087f15a0bfc");
assert.strictEqual(Buffer.from(x.ripemd160(new TextEncoder().encode("1234567890".repeat(8)))).toString("hex"), "9b752e45573d4b39f4dbd3323cab82bf63326bfb");
assert.strictEqual(Buffer.from(x.ripemd160(new TextEncoder().encode("a".repeat(1000000)))).toString("hex"), "52783243c1697bdbe16d37f97f68f08325dc1528");
ok("ripemd160 vectors");

// Seeds: both families decode; garbage / wrong checksum is rejected with a generic error (never the input)
assert.strictEqual((await x.decodeSeed(SECP)).type, "secp256k1");
assert.strictEqual((await x.decodeSeed(ED)).type, "ed25519");
for (const bad of ["", "sn259rEFXrQrWyx3Q7XneWcwV6dfM", "sEdSKaCy2JT7JaM7v95H9SxkhP9wS2s", "rhaehY8C4hGXBHyhF2fSYBD35ktB8o5T44", "0x1234"]) {
  await assert.rejects(x.decodeSeed(bad), (e) => e.message === "xrp_seed_invalid" && !e.message.includes(bad.slice(3, 10) || "zz"));
}
ok("seed decode (secp256k1 s..., ed25519 sEd..., bad seeds rejected)");

// Key + address derivation, signing bytes, signed blob, hash: identical to xrpl.js
for (const seed of [SECP, ED]) {
  const ref = REF[seed];
  const kp = await x.keypairFromSeed(seed);
  assert.strictEqual(hex(kp.publicKey), ref.publicKey, "pubkey " + seed.slice(0, 3));
  assert.strictEqual(await x.addressFromPublicKey(kp.publicKey), ref.address, "address " + seed.slice(0, 3));
  const tx = { TransactionType: "Payment", Account: ref.address, Destination: XRP_VAULT_ADDRESS, Amount: "1000000", Fee: "12", Flags: 0, Sequence: 7, LastLedgerSequence: 108918309, DestinationTag: 12345 };
  assert.strictEqual(hex(await x.signingData({ ...tx, SigningPubKey: ref.publicKey })), ref.unsignedForSigning, "signing bytes " + seed.slice(0, 3));
  const s = await x.signPayment(tx, kp);
  assert.strictEqual(s.blob, ref.blob, "blob " + seed.slice(0, 3));
  assert.strictEqual(s.hash, ref.hash, "hash " + seed.slice(0, 3));
  const data = await x.signingData({ ...tx, SigningPubKey: ref.publicKey });
  assert.ok(await kp.verify(data, Buffer.from(s.tx.TxnSignature, "hex")));
  const tampered = data.slice(); tampered[20] ^= 1;
  assert.ok(!(await kp.verify(tampered, Buffer.from(s.tx.TxnSignature, "hex"))), "tampered message must not verify");
  // no destination tag: field omitted
  const s2 = await x.signPayment({ ...tx, DestinationTag: undefined }, kp);
  assert.ok(!s2.blob.includes("2E00003039"));
}
ok("ed25519 + secp256k1 keys, addresses, serialization, signatures and hashes match xrpl.js");

// Addresses: classic r-address checksum; X-address rejected; destination tag 0..4294967295
assert.ok((await classifyXrpAddress(XRP_HOT_ADDRESS)).address && (await classifyXrpAddress(XRP_VAULT_ADDRESS)).address);
assert.strictEqual((await classifyXrpAddress("rwFVD477o9imXNCUyZ6dv1mtHNDKbKddPj")).error, "invalid_xrp_address");
assert.strictEqual((await classifyXrpAddress("XVLhHMPHU98es4dbozjVtdWzVrDjtV18pX8yuPT7y4xaEHi")).error, "xrp_xaddress");
assert.deepStrictEqual(x.parseXrpAmount("1"), { drops: 1000000n, amount: 1 });
assert.strictEqual(x.parseXrpAmount("0.0000001").error, "too_many_decimals");
assert.strictEqual(x.parseXrpAmount("0").error, "invalid_amount");
assert.strictEqual(x.parseXrpAmount("-1").error, "invalid_amount");
ok("address checksum / X-address / amount parsing");

/* ---------- mocked Worker env ---------- */
function makeEnv(extra = {}) {
  const kv = new Map();
  const sends = {};
  const env = {
    OTP_KV: { get: async (k) => (kv.has(k) ? kv.get(k) : null), put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } },
    GEMINI_GUARD: { idFromName: () => "id", get: () => ({ fetch: async (_u, init) => {
      const b = JSON.parse(init.body);
      if (b.op === "sendClaim") {
        if (sends[b.key]) return Response.json({ ok: false, error: "already_claimed" });
        if (b.usd > b.perSendCap + 0.005) return Response.json({ ok: false, error: "over_per_send_cap", cap: b.perSendCap });
        const mine = Object.values(sends).filter((e) => e.day === b.day && e.state !== "released").reduce((a, e) => a + e.usd, 0);
        if (mine + b.otherSpent + b.usd > b.dailyCap + 0.005) return Response.json({ ok: false, error: "over_daily_cap", remaining: b.dailyCap - mine - b.otherSpent });
        sends[b.key] = { day: b.day, usd: b.usd, state: "claimed" }; return Response.json({ ok: true });
      }
      if (b.op === "sendRelease") { if (sends[b.key]) sends[b.key].state = "released"; return Response.json({ ok: true }); }
      return Response.json({ ok: false });
    } }) },
    XRP_CONFIRM_WAIT_MS: 50, XRP_POLL_MS: 50,
    ...extra,
  };
  return { env, kv, sends };
}
// XRPL + price mock. state: balances (drops), owner counts, destination existence, tx results.
function mockNet(st) {
  resetXrpMemo();
  const calls = [];
  globalThis.fetch = async (url, init) => {
    url = String(url);
    if (url.includes("coinbase.com")) return Response.json({ price: String(st.px) });
    if (url.includes("coingecko")) return Response.json({ ripple: { usd: st.px } });
    const body = JSON.parse(init.body); const p = body.params[0] || {};
    calls.push({ url, method: body.method, p });
    const R = (result) => Response.json({ result: { status: "success", ...result } });
    switch (body.method) {
      case "account_info": {
        const a = st.accounts[p.account];
        if (!a) return Response.json({ result: { status: "error", error: "actNotFound" } });
        return R({ account_data: { Account: p.account, Balance: String(a.balance), OwnerCount: a.owner || 0, Sequence: a.seq || 1, Flags: a.flags || 0 }, ledger_index: 1000, validated: true });
      }
      case "server_state": return R({ state: { validated_ledger: { seq: 1000, reserve_base: 1000000, reserve_inc: 200000, base_fee: 10 } } });
      case "fee": return R({ drops: { open_ledger_fee: String(st.openFee || 10), minimum_fee: String(st.minFee || 10), base_fee: "10" } });
      case "submit": st.submits = (st.submits || 0) + 1; return R({ engine_result: st.engine || "tesSUCCESS" });
      case "tx": return st.tx ? R(st.tx) : Response.json({ result: { status: "error", error: "txnNotFound", searched_all: st.searchedAll === true } });
      case "ledger": return R({ ledger_index: st.ledgerNow || 1000 });
      default: return Response.json({ result: { status: "error", error: "unknownCmd" } });
    }
  };
  return calls;
}
const CFG = { maxTradeUsd: 25, maxDailyUsd: 50 };
const OTHER = "rLUEXYuLiQptky37CqLcm9USQpPiz5rkpD";   // a valid address that is not the hot wallet or vault
const baseOrder = (o) => ({ id: "wo_test1", side: "send", kind: "send", chain: "xrpl", symbol: "XRP", amountType: "coins", status: "awaiting_approval", createdAt: new Date().toISOString(), txs: [], ...o });
const netState = (o = {}) => ({ px: 2.0, accounts: { [XRP_HOT_ADDRESS]: { balance: 18000010, owner: 0, seq: 50 }, [XRP_VAULT_ADDRESS]: { balance: 27720995 } }, ...o });

// Open-ledger fee spike (seen live: 10 -> 5020 -> 12641 drops within seconds): plan still OK at a queue-level fee; only a full queue is "too high"
{
  const { env } = makeEnv();
  const v = await x.validateXrpSendOrder(env, { symbol: "XRP", to: XRP_VAULT_ADDRESS, amount: "1" });
  for (const [openFee, minFee, want] of [[10, 10, "ok12"], [3000, 10, "ok3600"], [5020, 10, "ok12"], [12641, 10, "ok12"], [12641, 9000, "high"]]) {
    mockNet(netState({ openFee, minFee }));
    const pr = await x.planXrpSend(env, CFG, { id: "q", ...v.order }, []);
    const high = pr.problems.some((p) => p.error === "xrp_fee_too_high");
    if (want === "high") assert.ok(high && !pr.ok, "full queue must be refused " + JSON.stringify(pr.problems));
    else { assert.ok(pr.ok && !high, `open ${openFee}: ` + JSON.stringify(pr.problems)); assert.equal(String(pr.plan.feeDrops), want.slice(2), `open ${openFee} fee`); }
  }
  ok("fee spike: 10/3000/5020/12641-drop open fee all plan OK (12, 3600, 12, 12 drops; queued during spikes); full queue refused");
}
// Vault shortcut: no Allow-list entry needed; 1 XRP to the vault plans cleanly
{
  const { env } = makeEnv(); mockNet(netState());
  const v = await x.validateXrpSendOrder(env, { symbol: "XRP", to: XRP_VAULT_ADDRESS, amount: "1" });
  assert.ok(v.order && v.order.to === XRP_VAULT_ADDRESS && v.order.toLabel === "XRP Vault" && v.order.destinationTag === null);
  const pr = await x.planXrpSend(env, CFG, { id: "q", ...v.order }, []);
  assert.ok(pr.ok, JSON.stringify(pr.problems));
  assert.strictEqual(pr.plan.amountDrops, "1000000"); assert.strictEqual(pr.plan.vaultShortcut, true); assert.strictEqual(pr.plan.usdEstimate, 2);
  assert.strictEqual(pr.plan.reserve.reserveXrp, 1); assert.strictEqual(pr.plan.gasEstimate.drops, 12);
}
ok("XRP Vault shortcut: 1 XRP to rwFVD… needs no Allow-list entry");

// Any other address: must be on the Allow list (chain xrpl, exact match) and past 48h
{
  const { env, kv } = makeEnv(); mockNet(netState({ accounts: { ...netState().accounts, [OTHER]: { balance: 50000000 } } }));
  const o = baseOrder({ to: OTHER, amount: 1, destinationTag: null });
  let pr = await x.planXrpSend(env, CFG, o, []);
  assert.deepStrictEqual(pr.problems.map((p) => p.error), ["recipient_not_allowlisted"]);
  kv.set("wallet:allow", JSON.stringify([{ id: "al_1", label: "Friend", chain: "xrpl", address: OTHER, addedAt: new Date().toISOString() }]));
  pr = await x.planXrpSend(env, CFG, o, []);
  assert.deepStrictEqual(pr.problems.map((p) => p.error), ["recipient_pending"]);
  kv.set("wallet:allow", JSON.stringify([{ id: "al_1", label: "Friend", chain: "xrpl", address: OTHER, addedAt: new Date(Date.now() - 49 * 3600e3).toISOString() }]));
  pr = await x.planXrpSend(env, CFG, o, []);
  assert.ok(pr.ok, JSON.stringify(pr.problems));
  kv.set("wallet:allow", JSON.stringify([{ id: "al_1", label: "Friend", chain: "xrpl", address: OTHER.toLowerCase(), addedAt: new Date(Date.now() - 49 * 3600e3).toISOString() }]));
  pr = await x.planXrpSend(env, CFG, o, []);
  assert.deepStrictEqual(pr.problems.map((p) => p.error), ["recipient_not_allowlisted"], "case-sensitive match");
}
ok("other XRP addresses: Allow list + 48h hold enforced, exact-case match");

// Hot wallet itself, bad tag
{
  const { env } = makeEnv(); mockNet(netState());
  assert.strictEqual((await x.validateXrpSendOrder(env, { to: XRP_HOT_ADDRESS, amount: "1" })).error, "recipient_is_wallet");
  assert.strictEqual((await x.validateXrpSendOrder(env, { to: XRP_VAULT_ADDRESS, amount: "1", destinationTag: "4294967296" })).error, "invalid_xrp_memo");
  assert.strictEqual((await x.validateXrpSendOrder(env, { to: XRP_VAULT_ADDRESS, amount: "1", destinationTag: "-1" })).error, "invalid_xrp_memo");
  assert.strictEqual((await x.validateXrpSendOrder(env, { to: XRP_VAULT_ADDRESS, amount: "1", destinationTag: "4294967295" })).order.destinationTag, "4294967295");
  assert.strictEqual((await x.validateXrpSendOrder(env, { to: XRP_VAULT_ADDRESS, amount: "1", destinationTag: "0" })).order.destinationTag, "0");
}
ok("rejects sending to the Hot Wallet itself; destination tag 0..4294967295");

// $25 per send, $50 per day (live price)
{
  const { env } = makeEnv(); mockNet(netState({ px: 2.0 }));
  let pr = await x.planXrpSend(env, CFG, baseOrder({ to: XRP_VAULT_ADDRESS, amount: 13 }), []);
  assert.deepStrictEqual(pr.problems.map((p) => p.error), ["exceeds_trade_cap"]);
  const spent = [{ id: "a", side: "send", chain: "solana", status: "confirmed", executedAt: new Date().toISOString(), usdEstimate: 45 }];
  pr = await x.planXrpSend(env, CFG, baseOrder({ to: XRP_VAULT_ADDRESS, amount: 3 }), spent);
  assert.deepStrictEqual(pr.problems.map((p) => p.error), ["exceeds_daily_cap"]);
  assert.ok(/left of \$50/.test(x.xrpProblemText(pr.problems[0])));
  mockNet(netState({ px: 0 })); resetXrpMemo();
  await assert.rejects(x.planXrpSend(env, CFG, baseOrder({ to: XRP_VAULT_ADDRESS, amount: 1 }), []), /price_unavailable/);
}
ok("$25 per send and $50 per day caps at the live XRP price; no price = no send");

// Reserve: keep 1 XRP + 0.2/object + 0.01 buffer after amount + fee; unactivated destination needs >= 1 XRP
{
  const { env } = makeEnv(); mockNet(netState({ px: 0.5, accounts: { [XRP_HOT_ADDRESS]: { balance: 2000000, owner: 2, seq: 5 }, [XRP_VAULT_ADDRESS]: { balance: 27720995 } } }));
  let pr = await x.planXrpSend(env, CFG, baseOrder({ to: XRP_VAULT_ADDRESS, amount: 1 }), []);
  assert.deepStrictEqual(pr.problems.map((p) => p.error), ["insufficient_xrp_reserve"]);
  assert.strictEqual(pr.problems[0].keepXrp, 1.41); assert.strictEqual(pr.problems[0].maxXrp, 0.589988);
  pr = await x.planXrpSend(env, CFG, baseOrder({ to: XRP_VAULT_ADDRESS, amount: 0.589988 }), []);
  assert.ok(pr.ok, JSON.stringify(pr.problems));
  pr = await x.planXrpSend(env, CFG, baseOrder({ to: XRP_VAULT_ADDRESS, amount: 0.589989 }), []);
  assert.deepStrictEqual(pr.problems.map((p) => p.error), ["insufficient_xrp_reserve"]);
  const { env: env2, kv } = makeEnv(); mockNet(netState());
  kv.set("wallet:allow", JSON.stringify([{ id: "al_1", label: "New", chain: "xrpl", address: OTHER, addedAt: new Date(Date.now() - 49 * 3600e3).toISOString() }]));
  pr = await x.planXrpSend(env2, CFG, baseOrder({ to: OTHER, amount: 0.5 }), []);
  assert.deepStrictEqual(pr.problems.map((p) => p.error), ["xrp_destination_not_activated"]);
  assert.ok(/at least 1 XRP/.test(x.xrpProblemText(pr.problems[0])));
  pr = await x.planXrpSend(env2, CFG, baseOrder({ to: OTHER, amount: 1 }), []);
  assert.ok(pr.ok);
  // destination requires a tag
  mockNet(netState({ accounts: { ...netState().accounts, [OTHER]: { balance: 5e6, flags: 0x00020000 } } }));
  pr = await x.planXrpSend(env2, CFG, baseOrder({ to: OTHER, amount: 1 }), []);
  assert.deepStrictEqual(pr.problems.map((p) => p.error), ["xrp_destination_tag_required"]);
}
ok("XRPL reserve (1 + 0.2×OwnerCount + 0.01 XRP), unactivated destination < 1 XRP, required destination tag");

// Missing / invalid / wrong secret: plain English, nothing signed or submitted
{
  const st = netState(); const calls = mockNet(st);
  for (const [extra, err, re] of [[{}, "xrp_key_missing", /add it in Cloudflare as the secret XRP_WALLET_SEED on the dap-otp Worker/i],
    [{ XRP_WALLET_SEED: "not-a-seed" }, "xrp_key_invalid", /isn't a valid XRP family seed/],
    [{ XRP_WALLET_SEED: SECP }, "xrp_key_mismatch", /different XRP account/],
    [{ XRP_WALLET_SEED: ED }, "xrp_key_mismatch", /different XRP account/]]) {
    x._resetXrpSignerCache();
    const { env, kv } = makeEnv(extra);
    const o = baseOrder({ to: XRP_VAULT_ADDRESS, amount: 1 });
    kv.set("wallet:orders", JSON.stringify([o]));
    const [res, code] = await x.executeXrpSend(env, CFG, o, [o], false);
    assert.strictEqual(code, 409); assert.strictEqual(res.error, err); assert.ok(re.test(res.message), res.message);
    assert.ok(!JSON.stringify(res).includes(SECP) && !JSON.stringify(res).includes(ED), "never echoes the seed");
    assert.strictEqual(o.status, "awaiting_approval");
    const setup = await x.xrpSendSetup(env);
    assert.strictEqual(setup.ready, false); assert.ok(setup.message && setup.secretName === "XRP_WALLET_SEED");
  }
  assert.strictEqual(calls.filter((c) => c.method === "submit").length, 0);
}
ok("missing / invalid / non-matching XRP_WALLET_SEED: plain-English message, nothing signed or sent");

// Website approval required: none / expired -> refused before any key use
{
  x._resetXrpSignerCache(); const { env } = makeEnv(); mockNet(netState());
  const o = baseOrder({ to: XRP_VAULT_ADDRESS, amount: 1 });
  let [res, code] = await x.executeXrpSend(env, CFG, o, [o], true);
  assert.strictEqual(code, 403); assert.strictEqual(res.error, "approval_invalid");
  o.approval = { method: "2fa", approvedAt: new Date(Date.now() - 20 * 60e3).toISOString(), expiresAt: new Date(Date.now() - 5 * 60e3).toISOString(), hash: "x", usedAt: null };
  [res, code] = await x.executeXrpSend(env, CFG, o, [o], true);
  assert.strictEqual(code, 403); assert.ok(/expired/.test(res.message));
  // approval hash covers the exact (case-sensitive) XRP address and the destination tag
  const f1 = approvalFields("wallet", { ...o, destinationTag: null }), f2 = approvalFields("wallet", { ...o, destinationTag: "7" });
  assert.strictEqual(f1.to, XRP_VAULT_ADDRESS); assert.notDeepStrictEqual(f1, f2);
  const evm = approvalFields("wallet", { ...o, chain: "eth", to: "0xAbC" }); assert.ok(!("destinationTag" in evm) && evm.to === "0xabc");
}
ok("website 2FA approval required and checked (none / expired refused); hash covers exact address + tag; EVM hash unchanged");

// Idempotent: a signed order is never re-signed; confirmed/failed return as-is; the same blob is re-broadcast and settles with the TXID
{
  x._resetXrpSignerCache(); const { env, kv } = makeEnv(); 
  const kp = await x.keypairFromSeed(ED);
  const s = await x.signPayment({ TransactionType: "Payment", Account: REF[ED].address, Destination: XRP_VAULT_ADDRESS, Amount: "1000000", Fee: "12", Flags: 0, Sequence: 7, LastLedgerSequence: 1020 }, kp);
  const o = baseOrder({ to: XRP_VAULT_ADDRESS, amount: 1, status: "submitted", xrp: { hash: s.hash, blob: s.blob, sequence: 7, fee: "12", ledger: 1000, lastLedgerSequence: 1020 },
    txs: [{ kind: "send", chain: "xrpl", hash: s.hash, status: "sent" }] });
  kv.set("wallet:orders", JSON.stringify([o]));
  const st = netState({ tx: { validated: true, ledger_index: 1003, meta: { TransactionResult: "tesSUCCESS", delivered_amount: "1000000" } } });
  mockNet(st);
  const [res] = await x.executeXrpSend(env, CFG, o, [o], true);
  assert.strictEqual(res.idempotent, true); assert.strictEqual(o.status, "confirmed");
  assert.ok(o.message.includes("Done: sent 1 XRP to your XRP Vault. TXID " + s.hash));
  assert.strictEqual(o.xrp.blob, s.blob, "same blob, never re-signed");
  const [res2] = await x.executeXrpSend(env, CFG, o, [o], true);
  assert.strictEqual(res2.idempotent, true); assert.strictEqual(res2.ok, true);
  // expired without landing -> "Didn't go through", nothing sent, day cap released
  const o2 = baseOrder({ id: "wo_test2", to: XRP_VAULT_ADDRESS, amount: 1, status: "submitted", xrp: { hash: s.hash, blob: s.blob, sequence: 7, fee: "12", ledger: 1000, lastLedgerSequence: 1020 }, txs: [{ kind: "send", chain: "xrpl", hash: s.hash, status: "sent" }] });
  const st2 = netState({ ledgerNow: 1025, searchedAll: true }); mockNet(st2);
  await x.checkXrpSend(env, o2);
  assert.strictEqual(o2.status, "failed"); assert.ok(/Didn't go through.*Nothing was sent/.test(o2.message));
  // past LastLedgerSequence but server lacks full history -> keeps checking (never declared failed on a guess)
  const o3 = baseOrder({ id: "wo_test3", to: XRP_VAULT_ADDRESS, amount: 1, status: "submitted", xrp: { ...o2.xrp }, txs: [{ kind: "send", chain: "xrpl", hash: s.hash, status: "sent" }] });
  mockNet(netState({ ledgerNow: 1025, searchedAll: false }));
  await x.checkXrpSend(env, o3);
  assert.strictEqual(o3.status, "submitted");
  // ledger said tec: XRP not sent, fee used
  const o4 = baseOrder({ id: "wo_test4", to: XRP_VAULT_ADDRESS, amount: 1, status: "submitted", xrp: { ...o2.xrp }, txs: [{ kind: "send", chain: "xrpl", hash: s.hash, status: "sent" }] });
  mockNet(netState({ tx: { validated: true, ledger_index: 1004, meta: { TransactionResult: "tecUNFUNDED_PAYMENT" } } }));
  await x.checkXrpSend(env, o4);
  assert.strictEqual(o4.status, "failed"); assert.ok(/rejected the send \(tecUNFUNDED_PAYMENT\).*not sent/.test(o4.message));
}
ok("idempotent execution: no re-sign, same blob re-broadcast, confirmed with TXID; expired => 'Didn't go through'; tec => failed with reason");

// Durable Object claim: the same order can never be claimed twice
{
  const { env } = makeEnv();
  const g = async (b) => (await env.GEMINI_GUARD.get().fetch("x", { method: "POST", body: JSON.stringify(b) })).json();
  assert.ok((await g({ op: "sendClaim", key: "wo_a", day: "d", usd: 2, perSendCap: 25, dailyCap: 50, otherSpent: 0 })).ok);
  assert.strictEqual((await g({ op: "sendClaim", key: "wo_a", day: "d", usd: 2, perSendCap: 25, dailyCap: 50, otherSpent: 0 })).error, "already_claimed");
}
ok("single claim per order");


// Full happy path through the REAL execute code: a throwaway copy of the Worker folder where the hot-wallet address is the
// public doc seed's address (so a mock seed can "match"). Production code has no test hook for this.
{
  const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path"); const url = await import("node:url");
  const src = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../worker/dap-otp");
  for (const seed of [ED, SECP]) {
    const hot = REF[seed].address;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xrpsend-"));
    for (const f of fs.readdirSync(src)) if (f.endsWith(".js")) fs.writeFileSync(path.join(tmp, f), fs.readFileSync(path.join(src, f), "utf8").replaceAll(XRP_HOT_ADDRESS, hot));
    const X = await import(path.join(tmp, "xrpsend.js")); const W = await import(path.join(tmp, "wallet.js")); const AC = await import(path.join(tmp, "approval-core.js"));
    X._setSleepForTests(async () => {});
    X._resetXrpSignerCache();
    const { env, kv, sends } = makeEnv({ XRP_WALLET_SEED: seed });
    const st = netState({ accounts: { [hot]: { balance: 18000010, owner: 0, seq: 50 }, [XRP_VAULT_ADDRESS]: { balance: 27720995 } } });
    let calls = mockNet(st);
    const setup = await X.xrpSendSetup(env);
    assert.strictEqual(setup.ready, true);
    const v = await X.validateXrpSendOrder(env, { symbol: "XRP", to: XRP_VAULT_ADDRESS, amount: "1" });
    const o = { id: "wo_full1", venue: "hot_wallet", source: "dashboard", createdAt: new Date().toISOString(), ...v.order, status: "awaiting_approval", txs: [] };
    o.approval = { method: "2fa", approvedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 15 * 60e3).toISOString(), hash: await AC.orderHash("wallet", o), usedAt: null };
    kv.set("wallet:orders", JSON.stringify([o]));
    // the tx lookup answers "validated tesSUCCESS" once the blob was submitted
    st.tx = null;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (u, init) => { const r = await realFetch(u, init); if (st.submits && !st.tx) st.tx = { validated: true, ledger_index: 1002, meta: { TransactionResult: "tesSUCCESS", delivered_amount: "1000000" } }; return r; };
    const r = await W.runApprovedXrpSend(env, "wo_full1");
    assert.strictEqual(r.ok, true, JSON.stringify(r)); assert.strictEqual(r.status, "confirmed");
    assert.ok(/^[0-9A-F]{64}$/.test(r.txid)); assert.ok(r.message.includes("Done: sent 1 XRP to your XRP Vault. TXID " + r.txid));
    const saved = JSON.parse(kv.get("wallet:orders")).find((y) => y.id === "wo_full1");
    assert.ok(saved.approval.usedAt, "approval used once"); assert.strictEqual(saved.xrp.lastLedgerSequence, 1020);
    const submitted = calls.filter((c) => c.method === "submit");
    assert.ok(submitted.length >= 1 && submitted.every((c) => c.p.tx_blob === saved.xrp.blob), "only the one signed blob is ever submitted");
    assert.strictEqual(submitted[0].url, "https://s1.ripple.com:51234/");
    assert.ok(!JSON.stringify(saved).includes(seed), "seed never stored");
    // second run (bot retry / double click): idempotent, nothing new signed or submitted
    const before = st.submits;
    const r2 = await W.runApprovedXrpSend(env, "wo_full1");
    assert.strictEqual(r2.status, "confirmed"); assert.strictEqual(st.submits, before);
    assert.strictEqual(sends["wo_full1"].state, "claimed");
    // a second order for $49 more on the same day is refused by the daily cap
    const big = { ...o, id: "wo_full2", amount: 12, approval: null };
    big.approval = { method: "2fa", approvedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 15 * 60e3).toISOString(), hash: await AC.orderHash("wallet", big), usedAt: null };
    const l = JSON.parse(kv.get("wallet:orders")); l.unshift(big); kv.set("wallet:orders", JSON.stringify(l));
    st.tx = null; st.submits = 0;
    const r3 = await W.runApprovedXrpSend(env, "wo_full2");
    assert.strictEqual(r3.ok, true, JSON.stringify(r3));   // $24 (2 + 24 = 26 <= 50)
    const big3 = { ...o, id: "wo_full3", amount: 12.5, approval: null };
    big3.approval = { method: "2fa", approvedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 15 * 60e3).toISOString(), hash: await AC.orderHash("wallet", big3), usedAt: null };
    const l3 = JSON.parse(kv.get("wallet:orders")); l3.unshift(big3); kv.set("wallet:orders", JSON.stringify(l3));
    st.tx = null; st.submits = 0;
    const r4 = await W.runApprovedXrpSend(env, "wo_full3");
    assert.strictEqual(r4.ok, false); assert.strictEqual(r4.status, "rejected"); assert.ok(/Over today's limit/.test(r4.message || ""), r4.message);
    assert.strictEqual(st.submits, 0, "nothing submitted over the cap");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
ok("full path (mock ed25519 AND secp256k1 seeds): approve -> sign -> submit s1 -> confirmed with TXID, approval used once, rerun idempotent, \$50/day refused");

// Outgoing Hot Wallet send shows in history right after the send: cache bust + out row + cost basis of a Hot -> Vault self-transfer
{
  const { bustXrpCaches, XRP_ACTIVITY_CACHE_KEY, rowsFromXrpTxs } = await import("../worker/dap-otp/xrp.js");
  const { loadChainActivity } = await import("../worker/dap-otp/activity.js");
  const { computeCostBasis } = await import("../worker/dap-otp/costbasis.js");
  const { env } = makeEnv();
  let fetches = 0;
  const fetcher = async () => { fetches++; return fetches === 1 ? [{ id: "a" }] : [{ id: "a" }, { id: "b" }]; };
  await loadChainActivity(env, "xrpl", XRP_HOT_ADDRESS, {}, fetcher);
  assert.equal((await loadChainActivity(env, "xrpl", XRP_HOT_ADDRESS, {}, fetcher)).rows.length, 1, "served from the 5-minute cache");
  await env.OTP_KV.put("wallet:xrp-hot-last", "{}"); await env.OTP_KV.put("wallet:xrp-vault-last", "{}");
  await bustXrpCaches(env);
  assert.ok(await env.OTP_KV.get(XRP_ACTIVITY_CACHE_KEY), "activity cache key matches loadChainActivity's key and the rows are kept");
  assert.equal(await env.OTP_KV.get("wallet:xrp-hot-last"), null); assert.equal(await env.OTP_KV.get("wallet:xrp-vault-last"), null);
  assert.equal((await loadChainActivity(env, "xrpl", XRP_HOT_ADDRESS, {}, fetcher)).rows.length, 2, "after the bust the new row appears at once");
  // out row from a real-shaped account_tx entry (Hot -> Vault, 1 XRP + 12 drops fee)
  const entry = (hash, date, Account, Destination, delta, addr) => ({ validated: true, tx: { hash, date, Account, Destination, TransactionType: "Payment" },
    meta: { TransactionResult: "tesSUCCESS", AffectedNodes: [{ ModifiedNode: { LedgerEntryType: "AccountRoot", FinalFields: { Account: addr, Balance: String(18000010 + delta) }, PreviousFields: { Balance: "18000010" } } }] } });
  const rows = rowsFromXrpTxs({ address: XRP_HOT_ADDRESS, price: 0.7676, hist: [], transactions: [
    entry("IN1", 818000000, "rUrYCcn3UkgC2ZXDWDvWT1D8VmM2X5Yiws", XRP_HOT_ADDRESS, 0, XRP_HOT_ADDRESS),
    entry("OUT1", 850000000, XRP_HOT_ADDRESS, XRP_VAULT_ADDRESS, -1000012, XRP_HOT_ADDRESS)] });
  const out = rows.find((r) => r.txHash === "OUT1");
  assert.ok(out && out.dir === "out" && out.type === "withdraw" && out.counterparty === XRP_VAULT_ADDRESS && out.status === "confirmed" && /xrpscan/.test(out.explorerUrl) && out.value === 0.77, JSON.stringify(out));
  // cost basis: 18 XRP received at $0.8152, 1.000012 sent to the Vault -> Hot keeps its average cost for the rest (same method as every other coin); no error, nothing unpriced
  const base = [{ id: "i", symbol: "XRP", chain: "xrpl", dir: "in", qty: 18, at: "2026-12-09T15:53:30.000Z", txHash: "IN1", status: "confirmed" }, { ...out }];
  const store = { prices: { "XRP|2026-12-09T15:53|xrpl": { price: 0.8152, source: "t", exact: true } }, dirty: false };
  const cb = await computeCostBasis(base, { store, maxFetch: 0 }).catch((e) => ({ err: String(e) }));
  assert.ok(!cb.err, String(cb.err));
  ok("send shows at once: cache bust keeps rows + refetches, Hot out row (To Vault, Confirmed, XRPScan, $0.77), cost basis call works with the self-transfer");
}
// Cold Worker: receive-time prices come from KV, so the XRP cost basis is priced on the first load even when Coinbase candles can't be fetched
{
  const { xrpReceiveCostBasis } = await import("../worker/dap-otp/xrp.js");
  const { env, kv } = makeEnv();
  const rows = [{ id: "i", symbol: "XRP", chain: "xrpl", source: "onchain", dir: "in", qty: 18, at: "2026-12-09T15:53:30.000Z", txHash: "IN1", status: "confirmed", bucket: "history" }];
  const t = Math.floor(Date.parse(rows[0].at) / 1000);
  await env.OTP_KV.put("wallet:costbasis:prices:v1:XRP", JSON.stringify({ prices: { ["XRP|" + (t - (t % 60))]: { price: 0.8152, source: "kv", exact: true } } }));
  globalThis.fetch = async () => { throw new Error("network down"); };
  const cb = await xrpReceiveCostBasis(rows, env);
  assert.ok(cb.unpriced === 0 && Math.abs(cb.remainingCostUsd - 14.6736) < 0.001, JSON.stringify({ u: cb.unpriced, c: cb.remainingCostUsd }));
  ok("XRP cost basis priced from the KV price store on a cold Worker (no Coinbase needed)");
}
console.log("all", n, "XRP send checks passed");
