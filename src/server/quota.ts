import { quotaEmail } from "./email/templates/quota";
import type { Env } from "./env";
import { sendOwnerEmailOnce } from "./ownerEmail";

/**
 * Monthly submission quota (plans.monthly_submissions, or users.submission_limit_override; NULL = unlimited).
 *
 * Counting: the queue consumer upserts usage.submissions once per clean submission (spam goes to
 * spam_submissions and never counts). When the returned count reaches the limit, it writes an owner-level flag
 * to KV (`quota:<ownerId>` = "YYYY-MM"). /submit reads only that flag on the hot path (one KV get, no D1), and
 * only when the flag is present re-checks D1, so a raised limit or plan upgrade takes effect at once.
 * Race-tolerant by design: no lock, so a burst can overshoot the limit by the few submissions in flight
 * (queue lag plus KV propagation, about a minute), as allowed in docs/plan/03-architecture.md section 10.
 */

export const quotaKey = (ownerId: string) => `quota:${ownerId}`;
export const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

/** Used when the owner's plan row is missing, matching the Free fallback in app/plans.ts. */
const FALLBACK_MONTHLY = 500;

/** HTTP status for an over-limit submission: 429 with Retry-After, per docs/plan/03-architecture.md section 10. */
export const OVER_QUOTA_STATUS = 429;
export const OVER_QUOTA_MESSAGE =
  "This form has reached its monthly submission limit, so your message was not sent. Please try again next month or contact the site owner another way.";

/** SQL expression for the owner's effective monthly limit; needs aliases `u` (users) and `p` (plans, may be NULL). */
export const LIMIT_SQL = `(CASE WHEN u.submission_limit_override IS NOT NULL THEN u.submission_limit_override
                               WHEN p.id IS NULL THEN ${FALLBACK_MONTHLY} ELSE p.monthly_submissions END)`;

/** Seconds until 00:00 UTC on the 1st of next month (at least 60, the KV TTL minimum). */
export function secondsUntilNextMonth(now = Date.now()): number {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return Math.max(60, Math.ceil((next - now) / 1000));
}

export async function ownerQuota(env: Env, ownerId: string, month: string) {
  const row = await env.DB.prepare(
    `SELECT COALESCE(us.submissions, 0) AS used, ${LIMIT_SQL} AS lim
       FROM users u LEFT JOIN plans p ON p.id = COALESCE(u.plan, 'free')
       LEFT JOIN usage us ON us.owner_id = u.id AND us.month = ?2
      WHERE u.id = ?1`,
  )
    .bind(ownerId, month)
    .first<{ used: number; lim: number | null }>();
  return { used: row?.used ?? 0, limit: row ? row.lim : FALLBACK_MONTHLY };
}

/** /submit gate. Cheap path: one KV read that is almost always empty. */
export async function isOverQuota(env: Env, ownerId: string, now = Date.now()): Promise<boolean> {
  const month = monthOf(now);
  const flag = await env.CACHE.get(quotaKey(ownerId));
  if (flag !== month) return false; // no flag, or one left over from an earlier month
  const q = await ownerQuota(env, ownerId, month);
  if (q.limit !== null && q.used >= q.limit) return true;
  await env.CACHE.delete(quotaKey(ownerId)); // limit raised or plan upgraded since the flag was set
  return false;
}

/** The alert level this month's count has reached (80% or 100% of the limit), or null below 80% (matches the terms). */
export function alertThreshold(used: number, limit: number | null): 80 | 100 | null {
  if (limit === null || limit <= 0) return null;
  if (used >= limit) return 100;
  if (used >= Math.ceil(limit * 0.8)) return 80;
  return null;
}

/**
 * Consumer hook after a clean submission was counted (`used` is the value RETURNING gave this ingest). Sets the
 * over-quota flag at the limit, and sends the 80% and 100% owner emails at most once each per month: the claim
 * is a row in owner_email_log (kind quota_80 / quota_100, period YYYY-MM), so concurrent ingests and queue
 * redeliveries can't send twice. Owners who turned usage alerts off (user_preferences.quota_alerts) get none.
 */
export async function onUsageCounted(
  env: Env,
  owner: { id: string; email: string | null; planName: string },
  used: number,
  limit: number | null,
  month: string,
  dashboardOrigin: string | null,
  now = Date.now(),
) {
  if (limit === null) return;
  if (used >= limit) {
    await env.CACHE.put(quotaKey(owner.id), month, { expirationTtl: secondsUntilNextMonth(now) + 86_400 });
  }
  const level = alertThreshold(used, limit);
  if (!level || !owner.email || !dashboardOrigin) return;
  await sendOwnerEmailOnce(
    env,
    { ownerId: owner.id, to: owner.email, kind: `quota_${level}`, period: month },
    async () => {
      const pref = await env.DB.prepare(`SELECT quota_alerts FROM user_preferences WHERE user_id = ?1`)
        .bind(owner.id)
        .first<{ quota_alerts: number }>();
      if (pref?.quota_alerts === 0) return null;
      return quotaEmail({
        appName: env.APP_NAME,
        used,
        limit,
        planName: owner.planName,
        url: `${dashboardOrigin}/account/billing`,
        preferencesUrl: `${dashboardOrigin}/account/preferences`,
        reached: level === 100,
      });
    },
    now,
  );
}
