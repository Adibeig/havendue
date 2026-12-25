/* HavenDue push cron worker.
 * Runs every minute (wrangler.toml), sends due Web Push
 * notifications from the shared D1 database (PUSH_DB), marks them
 * sent, deletes dead subscriptions (404/410) and prunes old rows.
 * Free for every user — notifications are not a Premium feature.
 *
 * Required bindings/secrets (Cloudflare dashboard, never in code):
 *   PUSH_DB            D1 database (same one bound to both Pages projects)
 *   VAPID_PUBLIC_KEY   secret/var (also embedded in the client)
 *   VAPID_PRIVATE_KEY  secret — entered by Konbi via takeover only
 *   VAPID_SUBJECT      optional, defaults to https://havendue.pages.dev
 */
import { sendPush } from "./webpush.mjs";

const BATCH = 20; /* free-tier CPU (10ms) + subrequest (50) headroom; benchmark after deploy */

export async function runDue(env, nowMs, fetchImpl) {
  const db = env.PUSH_DB;
  const due = await db.prepare(
    `SELECT e.id AS event_id, e.title, e.body, e.tag,
            s.id AS sub_id, s.endpoint, s.p256dh, s.auth
       FROM push_events e JOIN push_subs s ON s.id = e.sub_id
      WHERE e.sent = 0 AND e.at <= ?1
      ORDER BY e.at ASC LIMIT ?2`).bind(nowMs, BATCH).all();

  let sent = 0, failed = 0, gone = 0;
  for (const row of due.results || []) {
    const subscription = {
      endpoint: row.endpoint,
      keys: { p256dh: row.p256dh, auth: row.auth },
    };
    const payload = JSON.stringify({
      title: row.title, body: row.body, tag: row.tag, url: "./",
    });
    let status = 0;
    try {
      status = (await sendPush(subscription, payload, env, fetchImpl)).status;
    } catch { status = 0; }
    if (status >= 200 && status < 300) {
      sent++;
      await db.prepare(`UPDATE push_events SET sent = 1 WHERE id = ?1`)
        .bind(row.event_id).run();
    } else if (status === 404 || status === 410) {
      gone++;
      await db.batch([
        db.prepare(`DELETE FROM push_events WHERE sub_id = ?1`).bind(row.sub_id),
        db.prepare(`DELETE FROM push_subs WHERE id = ?1`).bind(row.sub_id),
      ]);
    } else {
      failed++;
      /* Leave unsent for the next cron tick, but not forever:
       * events older than a day are pruned below. */
    }
  }

  /* Prune: sent/expired events after 1 day, idle subs after 180 days. */
  await db.batch([
    db.prepare(`DELETE FROM push_events WHERE at < ?1`)
      .bind(nowMs - 86400000),
    db.prepare(`DELETE FROM push_events WHERE sub_id IN
      (SELECT id FROM push_subs WHERE updated_at < ?1)`)
      .bind(nowMs - 180 * 86400000),
    db.prepare(`DELETE FROM push_subs WHERE updated_at < ?1`)
      .bind(nowMs - 180 * 86400000),
  ]);
  return { due: (due.results || []).length, sent, failed, gone };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDue(env, Date.now()));
  },
  /* Health check only; never sends anything. */
  async fetch(request, env) {
    return new Response(JSON.stringify({
      ok: true,
      configured: Boolean(env.PUSH_DB && env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY),
    }), { headers: { "Content-Type": "application/json" } });
  },
};
