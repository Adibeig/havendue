/* HavenDue push-notification store (Cloudflare D1).
 * Duplicated verbatim in test/functions/_lib/push.mjs — each Pages
 * project bundles only its own root. A test enforces equality.
 *
 * Privacy: we store only what sending requires — the push
 * subscription (endpoint + keys the browser issued) and the
 * upcoming alert events the client computed (time + the exact
 * title/body to show). No account, no name, no reminder notes,
 * no money data. Turning notifications off deletes the row.
 * Events are replaced wholesale on every sync and pruned after
 * they fire; subscriptions idle >180 days are deleted by cron. */

export const MAX_EVENTS = 200;

export async function ensureSchema(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS push_subs (
      id TEXT PRIMARY KEY,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS push_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sub_id TEXT NOT NULL REFERENCES push_subs(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      tag TEXT NOT NULL,
      sent INTEGER NOT NULL DEFAULT 0
    )`),
    db.prepare(`CREATE INDEX IF NOT EXISTS push_events_due
      ON push_events(sent, at)`),
  ]);
}

export async function subIdForEndpoint(endpoint) {
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

export function validateSubscription(sub) {
  if (!sub || typeof sub.endpoint !== "string") return null;
  let url;
  try { url = new URL(sub.endpoint); } catch { return null; }
  if (url.protocol !== "https:" || sub.endpoint.length > 1024) return null;
  const keys = sub.keys || {};
  if (typeof keys.p256dh !== "string" || typeof keys.auth !== "string")
    return null;
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(keys.p256dh)) return null;
  if (!/^[A-Za-z0-9_-]{20,30}$/.test(keys.auth)) return null;
  return { endpoint: sub.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

export function validateEvents(events, nowMs) {
  if (!Array.isArray(events)) return null;
  const out = [];
  for (const e of events.slice(0, MAX_EVENTS)) {
    if (!e || typeof e.at !== "number" || !Number.isFinite(e.at)) continue;
    if (e.at < nowMs - 86400000 || e.at > nowMs + 370 * 86400000) continue;
    const title = String(e.title || "").slice(0, 120);
    const body = String(e.body || "").slice(0, 240);
    const tag = String(e.tag || "havendue").slice(0, 80);
    if (!title) continue;
    out.push({ at: Math.floor(e.at), title, body, tag });
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}

/* Replace a subscription's whole event list (client is source of
 * truth; reminders live on the device). */
export async function syncSubscription(db, sub, events, nowMs) {
  await ensureSchema(db);
  const id = await subIdForEndpoint(sub.endpoint);
  const stmts = [
    db.prepare(`INSERT INTO push_subs (id, endpoint, p256dh, auth, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT(id) DO UPDATE SET endpoint=?2, p256dh=?3, auth=?4, updated_at=?5`)
      .bind(id, sub.endpoint, sub.keys.p256dh, sub.keys.auth, nowMs),
    db.prepare(`DELETE FROM push_events WHERE sub_id = ?1`).bind(id),
  ];
  for (const e of events) {
    stmts.push(db.prepare(
      `INSERT INTO push_events (sub_id, at, title, body, tag) VALUES (?1,?2,?3,?4,?5)`)
      .bind(id, e.at, e.title, e.body, e.tag));
  }
  await db.batch(stmts);
  return { id, stored: events.length };
}

export async function deleteSubscription(db, endpoint) {
  await ensureSchema(db);
  const id = await subIdForEndpoint(endpoint);
  await db.batch([
    db.prepare(`DELETE FROM push_events WHERE sub_id = ?1`).bind(id),
    db.prepare(`DELETE FROM push_subs WHERE id = ?1`).bind(id),
  ]);
  return { id };
}

export function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

export async function handlePushSync(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return jsonResponse({}, 204);
  if (request.method !== "POST") return jsonResponse({ error: "method" }, 405);
  if (!env.PUSH_DB) return jsonResponse({ error: "push_not_configured" }, 503);
  let data;
  try { data = await request.json(); } catch { return jsonResponse({ error: "bad_json" }, 400); }
  const sub = validateSubscription(data && data.subscription);
  if (!sub) return jsonResponse({ error: "bad_subscription" }, 400);
  const now = Date.now();
  const events = validateEvents(data.events, now);
  if (!events) return jsonResponse({ error: "bad_events" }, 400);
  const result = await syncSubscription(env.PUSH_DB, sub, events, now);
  return jsonResponse({ ok: true, stored: result.stored });
}

export async function handlePushUnsubscribe(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return jsonResponse({}, 204);
  if (request.method !== "POST") return jsonResponse({ error: "method" }, 405);
  if (!env.PUSH_DB) return jsonResponse({ error: "push_not_configured" }, 503);
  let data;
  try { data = await request.json(); } catch { return jsonResponse({ error: "bad_json" }, 400); }
  if (!data || typeof data.endpoint !== "string")
    return jsonResponse({ error: "bad_endpoint" }, 400);
  await deleteSubscription(env.PUSH_DB, data.endpoint);
  return jsonResponse({ ok: true });
}
