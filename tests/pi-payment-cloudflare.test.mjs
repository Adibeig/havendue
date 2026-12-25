// Cloudflare Pages Functions port of the Pi payment backend.
// Handlers take a Pages context { request, env }; fetch is mocked.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createApproveHandler, createCompleteHandler,
  createCancelHandler, createHealthHandler,
} from "../functions/_lib/pi.mjs";

const env = { PI_API_KEY: "test-key-not-real" };
const ctx = (body, headers = { authorization: "Bearer user-token" }, e = env) => ({
  request: new Request("https://havendue-test.pages.dev/api/x", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }),
  env: e,
});

function mockFetch(paymentOverrides = {}, calls = []) {
  return async (url, options = {}) => {
    calls.push({ url, options });
    const ok = (data) => ({ ok: true, status: 200, json: async () => data });
    if (url.endsWith("/me")) return ok({ uid: "u1", username: "konbi" });
    if (url.includes("/approve")) return ok({ identifier: "p1" });
    if (url.includes("/complete")) return ok({ identifier: "p1" });
    if (url.includes("/cancel")) return ok({ identifier: "p1" });
    return ok({ identifier: "p1", amount: 1, direction: "user_to_app",
                metadata: { product: "premium" }, user_uid: "u1", ...paymentOverrides });
  };
}

test("approve: validates then approves with Key auth", async () => {
  const calls = [];
  const res = await createApproveHandler({ fetchImpl: mockFetch({}, calls) })(ctx({ paymentId: "p1" }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).approved, true);
  const approve = calls.find((c) => c.url.endsWith("/payments/p1/approve"));
  assert.ok(approve);
  assert.equal(approve.options.headers.Authorization, "Key test-key-not-real");
});

test("approve: rejects amount mismatch without approving", async () => {
  const calls = [];
  const res = await createApproveHandler({ fetchImpl: mockFetch({ amount: 0.01 }, calls) })(ctx({ paymentId: "p1" }));
  assert.equal(res.status, 400);
  assert.ok(!calls.some((c) => c.url.includes("/approve")));
});

test("approve: rejects missing access token", async () => {
  const res = await createApproveHandler({ fetchImpl: mockFetch() })(ctx({ paymentId: "p1" }, {}));
  assert.equal(res.status, 401);
});

test("complete: grants premium only after Pi completion", async () => {
  const calls = [];
  const res = await createCompleteHandler({ fetchImpl: mockFetch({}, calls) })(ctx({ paymentId: "p1", txid: "tx1" }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).premium, true);
  const complete = calls.find((c) => c.url.endsWith("/payments/p1/complete"));
  assert.deepEqual(JSON.parse(complete.options.body), { txid: "tx1" });
});

test("complete: rejects other user's payment", async () => {
  const res = await createCompleteHandler({ fetchImpl: mockFetch({ user_uid: "someone-else" }) })(ctx({ paymentId: "p1", txid: "tx1" }));
  assert.equal(res.status, 400);
});

test("missing PI_API_KEY fails closed", async () => {
  const res = await createApproveHandler({ fetchImpl: mockFetch() })(ctx({ paymentId: "p1" }, { authorization: "Bearer user-token" }, {}));
  assert.equal(res.status, 500);
});

test("cancel: cancels incomplete payment without txid", async () => {
  const calls = [];
  const res = await createCancelHandler({ fetchImpl: mockFetch({ transaction: null }, calls) })(ctx({ paymentId: "p1" }));
  assert.equal(res.status, 200);
  assert.ok(calls.some((c) => c.url.endsWith("/payments/p1/cancel")));
});

test("cancel: refuses payment with txid", async () => {
  const res = await createCancelHandler({ fetchImpl: mockFetch({ transaction: { txid: "tx1" } }) })(ctx({ paymentId: "p1" }));
  assert.equal(res.status, 400);
});

const healthCtx = (e) => ({
  request: new Request("https://havendue-test.pages.dev/api/pi-health"),
  env: e,
});

test("health: no key -> configured false", async () => {
  const res = await createHealthHandler({ fetchImpl: mockFetch() })(healthCtx({}));
  assert.deepEqual(await res.json(), { configured: false });
});

test("health: valid key (Pi 404) -> keyAccepted true, no key material", async () => {
  const fetchImpl = async () => ({ ok: false, status: 404, json: async () => ({}) });
  const res = await createHealthHandler({ fetchImpl })(healthCtx(env));
  const body = await res.json();
  assert.deepEqual(body, { configured: true, piStatus: 404, keyAccepted: true });
  assert.ok(!JSON.stringify(body).includes("test-key"));
});

test("health: wrong key (Pi 401) -> keyAccepted false", async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, json: async () => ({}) });
  const res = await createHealthHandler({ fetchImpl })(healthCtx(env));
  assert.deepEqual(await res.json(), { configured: true, piStatus: 401, keyAccepted: false });
});

test("OPTIONS preflight returns 204 with CORS", async () => {
  const res = await createApproveHandler({ fetchImpl: mockFetch() })({
    request: new Request("https://havendue-test.pages.dev/api/pi-payment-approve", { method: "OPTIONS" }),
    env,
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
});

test("main and test copies of the shared lib are identical", () => {
  const main = readFileSync(new URL("../functions/_lib/pi.mjs", import.meta.url), "utf8");
  const testCopy = readFileSync(new URL("../test/functions/_lib/pi.mjs", import.meta.url), "utf8");
  assert.equal(main, testCopy);
});
