// Shared helpers for HavenDue Pi U2A payment Netlify Functions.
// The Server API Key is read ONLY from the PI_API_KEY environment
// variable (set in Netlify site settings). Never hardcode it.
const PI_API_BASE = "https://api.minepi.com/v2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export function json(statusCode, body) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS_HEADERS },
    body: JSON.stringify(body),
  };
}

export function preflight(event) {
  if (event.httpMethod !== "OPTIONS") return null;
  return { statusCode: 204, headers: { ...CORS_HEADERS, "Access-Control-Max-Age": "86400" }, body: "" };
}

export function premiumPrice(env) {
  const raw = Number(env.PREMIUM_PRICE_PI ?? "1");
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

async function piFetch(fetchImpl, env, path, options = {}) {
  const key = env.PI_API_KEY;
  if (!key) throw Object.assign(new Error("PI_API_KEY not configured"), { status: 500 });
  const res = await fetchImpl(`${PI_API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Key ${key}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(`Pi API ${res.status}`), { status: 502, piStatus: res.status });
  }
  return data;
}

// Verify the caller's Pi access token and return the trusted user.
async function verifyUser(fetchImpl, event) {
  const auth = event.headers?.authorization || event.headers?.Authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) throw Object.assign(new Error("Missing access token"), { status: 401 });
  const res = await fetchImpl(`${PI_API_BASE}/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw Object.assign(new Error("Invalid access token"), { status: 401 });
  return res.json();
}

function parseBody(event) {
  try { return JSON.parse(event.body || "{}"); } catch { return {}; }
}

function validatePayment(payment, env, user) {
  if (!payment || typeof payment !== "object") return "payment not found";
  if (payment.direction && payment.direction !== "user_to_app") return "wrong direction";
  if (Number(payment.amount) !== premiumPrice(env)) return "amount mismatch";
  if (payment.metadata?.product !== "premium") return "product mismatch";
  if (payment.user_uid && user?.uid && payment.user_uid !== user.uid) return "user mismatch";
  return null;
}

// Safe diagnostic: is PI_API_KEY configured, and does Pi accept it?
// Calls GET /payments/<nonexistent> with Key auth. A valid key gets
// 404 (payment not found); an invalid/wrong-app key gets 401/403.
// Never returns the key or any part of it.
export function createHealthHandler({ fetchImpl = fetch, env = process.env } = {}) {
  return async (event) => {
    const pre = preflight(event); if (pre) return pre;
    if (!env.PI_API_KEY) return json(200, { configured: false });
    try {
      const res = await fetchImpl(`${PI_API_BASE}/payments/diagnostic-nonexistent-id`, {
        headers: { Authorization: `Key ${env.PI_API_KEY}` },
      });
      return json(200, { configured: true, piStatus: res.status, keyAccepted: res.status === 404 });
    } catch {
      return json(200, { configured: true, piStatus: 0, keyAccepted: false });
    }
  };
}

export function createApproveHandler({ fetchImpl = fetch, env = process.env } = {}) {
  return async (event) => {
    const pre = preflight(event); if (pre) return pre;
    if (event.httpMethod !== "POST") return json(405, { error: "method not allowed" });
    try {
      const { paymentId } = parseBody(event);
      if (!paymentId || typeof paymentId !== "string") return json(400, { error: "paymentId required" });
      const user = await verifyUser(fetchImpl, event);
      const payment = await piFetch(fetchImpl, env, `/payments/${encodeURIComponent(paymentId)}`);
      const problem = validatePayment(payment, env, user);
      if (problem) return json(400, { error: problem });
      await piFetch(fetchImpl, env, `/payments/${encodeURIComponent(paymentId)}/approve`, { method: "POST" });
      return json(200, { approved: true });
    } catch (e) {
      return json(e.status || 500, { error: e.message || "approve failed" });
    }
  };
}

export function createCompleteHandler({ fetchImpl = fetch, env = process.env } = {}) {
  return async (event) => {
    const pre = preflight(event); if (pre) return pre;
    if (event.httpMethod !== "POST") return json(405, { error: "method not allowed" });
    try {
      const { paymentId, txid } = parseBody(event);
      if (!paymentId || !txid) return json(400, { error: "paymentId and txid required" });
      const user = await verifyUser(fetchImpl, event);
      const payment = await piFetch(fetchImpl, env, `/payments/${encodeURIComponent(paymentId)}`);
      const problem = validatePayment(payment, env, user);
      if (problem) return json(400, { error: problem });
      // Premium is granted only after Pi confirms completion (HTTP 200).
      await piFetch(fetchImpl, env, `/payments/${encodeURIComponent(paymentId)}/complete`, {
        method: "POST",
        body: JSON.stringify({ txid }),
      });
      return json(200, { completed: true, premium: true });
    } catch (e) {
      return json(e.status || 500, { error: e.message || "complete failed" });
    }
  };
}

// Cancel an incomplete payment that has no blockchain transaction,
// so the user can start a new payment. Refuses if a txid exists
// (that payment must be completed, not cancelled).
export function createCancelHandler({ fetchImpl = fetch, env = process.env } = {}) {
  return async (event) => {
    const pre = preflight(event); if (pre) return pre;
    if (event.httpMethod !== "POST") return json(405, { error: "method not allowed" });
    try {
      const { paymentId } = parseBody(event);
      if (!paymentId || typeof paymentId !== "string") return json(400, { error: "paymentId required" });
      const user = await verifyUser(fetchImpl, event);
      const payment = await piFetch(fetchImpl, env, `/payments/${encodeURIComponent(paymentId)}`);
      const problem = validatePayment(payment, env, user);
      if (problem) return json(400, { error: problem });
      if (payment.transaction?.txid) return json(400, { error: "payment has transaction; complete it instead" });
      await piFetch(fetchImpl, env, `/payments/${encodeURIComponent(paymentId)}/cancel`, { method: "POST" });
      return json(200, { cancelled: true });
    } catch (e) {
      return json(e.status || 500, { error: e.message || "cancel failed" });
    }
  };
}
