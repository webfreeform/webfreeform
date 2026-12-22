import { monthlyReportEmail } from "./email/templates/monthlyReport";
import { isDev, type Env } from "./env";
import { sendOwnerEmailOnce } from "./ownerEmail";

/**
 * Monthly report emails (WP6, docs/plan/11-feature-parity.md). Called from the 5-minute cron in src/worker.ts.
 *
 * - Covers the previous calendar month. Usage is counted per UTC month, so the report for a month goes out once
 *   that UTC month is over AND the owner's own clock (user_preferences.timezone, NULL = UTC) has reached the
 *   1st: owners west of UTC get it a few hours later, never before their month ends.
 * - Once per owner and month, retried after a temporary failure (ownerEmail.ts).
 * - Sent in the first 7 days of the month only (a mid-month deploy sends nothing stale).
 * - Bounded: at most REPORTS_PER_RUN emails and MAX_SCAN candidate rows per run.
 * - Respects user_preferences.monthly_report (missing row = on). Skips deleted, blocked and unverified accounts,
 *   and accounts that had no form before the month ended.
 */
export const REPORTS_PER_RUN = 25;
/** Reports go out during the first week of the month only, so a mid-month deploy doesn't send a stale one. */
export const SEND_WINDOW_MS = 7 * 86_400_000;
const PAGE = 100;
const MAX_SCAN = 1000;

/** "YYYY-MM" of the UTC month before `now`. */
export function previousMonth(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

/** "YYYY-MM" of `now` on the clock of `timeZone` (invalid or missing zone = UTC). */
export function localMonth(now: number, timeZone: string | null | undefined): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "UTC", year: "numeric", month: "2-digit" }).formatToParts(now);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    if (y && m) return `${y}-${m}`;
  } catch {
    /* unknown zone: fall through to UTC */
  }
  return new Date(now).toISOString().slice(0, 7);
}

/** The report for `period` is due once the owner's local month is past it (the UTC month always is). */
export const reportDue = (now: number, timeZone: string | null | undefined, period: string) => localMonth(now, timeZone) > period;

function dashboardOrigin(env: Env): string | null {
  if (env.APP_ORIGIN) return new URL(env.APP_ORIGIN).origin;
  if (env.APP_HOST) return `https://${env.APP_HOST}`;
  return isDev(env) ? "http://localhost:5173" : null;
}

export async function runMonthlyReports(env: Env, now = Date.now()): Promise<{ sent: number }> {
  const origin = dashboardOrigin(env);
  if (!origin) return { sent: 0 };
  const period = previousMonth(now);
  const d = new Date(now);
  const periodEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  if (now - periodEnd >= SEND_WINDOW_MS) return { sent: 0 };
  const before = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 2, 1)).toISOString().slice(0, 7);

  let sent = 0;
  let scanned = 0;
  let cursor = "";
  while (scanned < MAX_SCAN && sent < REPORTS_PER_RUN) {
    const { results } = await env.DB.prepare(
      `SELECT u.id, u.email, p.timezone FROM users u LEFT JOIN user_preferences p ON p.user_id = u.id
        WHERE u.id > ?1 AND u.deleted_at IS NULL AND COALESCE(u.status, 'active') = 'active' AND u.email_verified = 1
          AND COALESCE(p.monthly_report, 1) = 1
          AND EXISTS (SELECT 1 FROM forms f WHERE f.owner_id = u.id AND f.deleted_at IS NULL AND f.created_at < ?2)
          AND NOT EXISTS (SELECT 1 FROM owner_email_log l WHERE l.owner_id = u.id AND l.kind = 'monthly_report' AND l.period = ?3)
        ORDER BY u.id LIMIT ?4`,
    )
      .bind(cursor, periodEnd, period, PAGE)
      .all<{ id: string; email: string; timezone: string | null }>();
    if (results.length === 0) break;
    scanned += results.length;
    cursor = results[results.length - 1]!.id;

    for (const u of results) {
      if (sent >= REPORTS_PER_RUN) break;
      if (!reportDue(now, u.timezone, period)) continue;
      try {
        const ok = await sendOwnerEmailOnce(
          env,
          { ownerId: u.id, to: u.email, kind: "monthly_report", period },
          async () => {
            const [usage, prev, forms] = await Promise.all([
              env.DB.prepare(`SELECT submissions, spam_submissions, emails_sent FROM usage WHERE owner_id = ?1 AND month = ?2`)
                .bind(u.id, period)
                .first<{ submissions: number; spam_submissions: number; emails_sent: number }>(),
              env.DB.prepare(`SELECT submissions FROM usage WHERE owner_id = ?1 AND month = ?2`).bind(u.id, before).first<{ submissions: number }>(),
              env.DB.prepare(`SELECT COUNT(*) AS n FROM forms WHERE owner_id = ?1 AND deleted_at IS NULL AND status = 'active'`)
                .bind(u.id)
                .first<{ n: number }>(),
            ]);
            return monthlyReportEmail({
              appName: env.APP_NAME,
              period,
              submissions: usage?.submissions ?? 0,
              spam: usage?.spam_submissions ?? 0,
              emailsSent: usage?.emails_sent ?? 0,
              previousSubmissions: prev?.submissions ?? 0,
              activeForms: forms?.n ?? 0,
              dashboardUrl: `${origin}/`,
              preferencesUrl: `${origin}/account/preferences`,
            });
          },
          now,
        );
        if (ok) sent++;
      } catch (err) {
        // One account's problem must not hold up everyone after it; the claim is back, so the next run tries again.
        console.error("Monthly report failed", err instanceof Error ? err.message : String(err));
      }
    }
    if (results.length < PAGE) break;
  }
  return { sent };
}
