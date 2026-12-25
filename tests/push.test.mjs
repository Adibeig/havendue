import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { encryptPayload, sendPush, b64urlEncode, b64urlDecode }
  from "../worker/src/webpush.mjs";
import { validateSubscription, validateEvents, syncSubscription,
  deleteSubscription, handlePushSync } from "../functions/_lib/push.mjs";
import { runDue } from "../worker/src/index.js";

async function makeReceiver() {
  const kp = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    kp, auth,
    subscription: {
      endpoint: "https://push.example.com/send/abc",
      keys: { p256dh: b64urlEncode(pub), auth: b64urlEncode(auth) },
    },
  };
}
async function makeVapid() {
  const kp = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  return { VAPID_PUBLIC_KEY: b64urlEncode(pub), VAPID_PRIVATE_KEY: jwk.d, kp };
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
/* Receiver-side decrypt (RFC 8291) to prove the sender is correct. */
async function decrypt(receiver, body) {
  const salt = body.slice(0, 16);
  const keyLen = body[20];
  const asPublic = body.slice(21, 21 + keyLen);
  const ciphertext = body.slice(21 + keyLen);
  const uaPublic = b64urlDecode(receiver.subscription.keys.p256dh);
  const asKey = await crypto.subtle.importKey(
    "raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: asKey }, receiver.kp.privateKey, 256));
  const enc = new TextEncoder();
  const ikm = await hkdf(receiver.auth, shared,
    concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce, tagLength: 128 }, key, ciphertext));
  assert.equal(plain[plain.length - 1], 2); // final-record delimiter
  return new TextDecoder().decode(plain.slice(0, -1));
}

test("aes128gcm payload decrypts on the receiver side", async () => {
  const receiver = await makeReceiver();
  const payload = JSON.stringify({ title: "HavenDue — پاسپورت", body: "due · 2027-01-01" });
  const body = await encryptPayload(receiver.subscription, payload);
  assert.equal(await decrypt(receiver, body), payload);
});

test("sendPush posts VAPID-signed aes128gcm to the endpoint", async () => {
  const receiver = await makeReceiver();
  const vapid = await makeVapid();
  let seen = null;
  const res = await sendPush(receiver.subscription, "hello", vapid,
    async (url, opts) => { seen = { url, opts }; return { status: 201 }; });
  assert.equal(res.status, 201);
  assert.equal(seen.url, receiver.subscription.endpoint);
  assert.equal(seen.opts.headers["Content-Encoding"], "aes128gcm");
  const m = /^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/
    .exec(seen.opts.headers.Authorization);
  assert.ok(m, "vapid authorization header");
  assert.equal(m[2], vapid.VAPID_PUBLIC_KEY);
  const [h, p, sig] = m[1].split(".");
  const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
  assert.equal(claims.aud, "https://push.example.com");
  const ok = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, vapid.kp.publicKey,
    b64urlDecode(sig), new TextEncoder().encode(h + "." + p));
  assert.ok(ok, "JWT signature verifies");
  assert.equal(await decrypt(receiver, seen.opts.body), "hello");
});

test("subscription + event validation", async () => {
  const receiver = await makeReceiver();
  assert.ok(validateSubscription(receiver.subscription));
  assert.equal(validateSubscription({ endpoint: "http://x", keys: {} }), null);
  assert.equal(validateSubscription(null), null);
  const now = Date.now();
  const events = validateEvents([
    { at: now + 60000, title: "B", body: "x", tag: "b" },
    { at: now - 99999999, title: "old" },
    { at: now + 1000, title: "A" },
    { at: "nope", title: "bad" },
    { at: now + 2000, title: "" },
  ], now);
  assert.deepEqual(events.map((e) => e.title), ["A", "B"]);
  assert.equal(validateEvents("nope", now), null);
});

/* Minimal fake D1 recording statements. */
function fakeDb(dueRows = []) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        sql, args: [],
        bind(...a) { this.args = a; return this; },
        async run() { calls.push({ sql, args: this.args }); return {}; },
        async all() { calls.push({ sql, args: this.args }); return { results: dueRows }; },
      };
    },
    async batch(stmts) { for (const s of stmts) calls.push({ sql: s.sql, args: s.args }); },
  };
}

test("sync replaces events; unsubscribe deletes", async () => {
  const receiver = await makeReceiver();
  const db = fakeDb();
  const now = Date.now();
  const r = await syncSubscription(db, receiver.subscription,
    [{ at: now + 1000, title: "T", body: "B", tag: "t" }], now);
  assert.equal(r.stored, 1);
  assert.ok(db.calls.some((c) => c.sql.includes("INSERT INTO push_subs")));
  assert.ok(db.calls.some((c) => c.sql.includes("DELETE FROM push_events")));
  assert.ok(db.calls.some((c) => c.sql.includes("INSERT INTO push_events")));
  await deleteSubscription(db, receiver.subscription.endpoint);
  assert.ok(db.calls.some((c) => c.sql.includes("DELETE FROM push_subs")));
});

test("sync endpoint fails closed without D1 binding", async () => {
  const res = await handlePushSync({
    request: new Request("https://havendue.pages.dev/api/push-sync",
      { method: "POST", body: "{}" }),
    env: {},
  });
  assert.equal(res.status, 503);
});

test("cron sends due events, marks sent, deletes gone subs", async () => {
  const receiver = await makeReceiver();
  const vapid = await makeVapid();
  const rows = [
    { event_id: 1, title: "T1", body: "B1", tag: "a", sub_id: "s1",
      endpoint: receiver.subscription.endpoint,
      p256dh: receiver.subscription.keys.p256dh,
      auth: receiver.subscription.keys.auth },
    { event_id: 2, title: "T2", body: "B2", tag: "b", sub_id: "s2",
      endpoint: "https://push.example.com/gone",
      p256dh: receiver.subscription.keys.p256dh,
      auth: receiver.subscription.keys.auth },
  ];
  const db = fakeDb(rows);
  let n = 0;
  const out = await runDue({ PUSH_DB: db, ...vapid }, Date.now(),
    async () => ({ status: ++n === 1 ? 201 : 410 }));
  assert.deepEqual(out, { due: 2, sent: 1, failed: 0, gone: 1 });
  assert.ok(db.calls.some((c) => c.sql.includes("UPDATE push_events SET sent = 1")));
  assert.ok(db.calls.some((c) => c.sql.includes("DELETE FROM push_subs WHERE id")));
});

test("push lib copies identical in both Pages roots", () => {
  const a = readFileSync(new URL("../functions/_lib/push.mjs", import.meta.url), "utf8");
  const b = readFileSync(new URL("../test/functions/_lib/push.mjs", import.meta.url), "utf8");
  assert.equal(a, b);
});

test("no VAPID private key material in repo files", () => {
  for (const f of ["../index.html", "../test/index.html", "../worker/src/index.js",
                   "../worker/wrangler.toml", "../functions/_lib/push.mjs"]) {
    const s = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.ok(!s.includes("VAPID_PRIVATE_KEY="), f);
    assert.ok(!/BEGIN (EC )?PRIVATE KEY/.test(s), f);
  }
});
