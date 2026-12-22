import type { Env } from "./env";

/**
 * Submission retention (docs/plan/07-database-review.md "Retention cron").
 *
 * submissions.expires_at is set at insert from the form's retention_days, else the owner's plan
 * default_retention_days (NULL = keep forever). The plan default is also the longest a form may choose. Spam uses the plan's spam_retention_days, never longer than
 * the clean retention. The cron deletes expired rows in bounded batches through idx_submissions_expires.
 */

export const DAY_MS = 86_400_000;
/** Days between deleting a form or an account and the hard delete (purge.ts). Restores work inside this window. */
export const GRACE_PERIOD_DAYS = 30;
/** Rows looked at per purge batch (one D1 batch, bounded work). */
export const PURGE_BATCH = 500;
/** Batches per cron run at most. The cron runs every 5 minutes, so this drains 2,000 rows per run. */
export const PURGE_MAX_BATCHES = 4;

/** Used when the owner's plan row is missing, matching the Free fallback in app/plans.ts. */
const FALLBACK_RETENTION_DAYS = 30;
const FALLBACK_SPAM_RETENTION_DAYS = 7;

/** FROM-clause joins that give `f` (form), `u` (owner) and `p` (plan, may be NULL) for a form id expression. */
export const RETENTION_JOINS = `LEFT JOIN users u ON u.id = f.owner_id LEFT JOIN plans p ON p.id = COALESCE(u.plan, 'free')`;

/**
 * SQL expression for a submission's expires_at, given SQL expressions for its created_at and is_spam (0/1).
 * Needs the aliases `f` (forms, may be NULL), `p` (plans, may be NULL) in scope. NULL = keep forever.
 */
export function expiresAtSql(createdAt: string, isSpam: string): string {
  // The plan's default_retention_days is also its ceiling (Free 30 days, paid 1 year, as /pricing says): a form
  // may choose a shorter period, never a longer one. Capping here, not only in the settings API, means a
  // downgrade shortens retention for forms that chose a longer period on a paid plan.
  // forms.keep_forever (retention "never", plan-gated in code by features.retention.forever) keeps clean rows forever.
  const clean = `(CASE WHEN f.keep_forever = 1 THEN NULL
                       WHEN p.id IS NULL THEN min(COALESCE(f.retention_days, ${FALLBACK_RETENTION_DAYS}), ${FALLBACK_RETENTION_DAYS})
                       WHEN p.default_retention_days IS NULL THEN f.retention_days
                       ELSE min(COALESCE(f.retention_days, p.default_retention_days), p.default_retention_days) END)`;
  const spam = `COALESCE(p.spam_retention_days, ${FALLBACK_SPAM_RETENTION_DAYS})`;
  return `(CASE WHEN ${isSpam} = 1 THEN ${createdAt} + min(${spam}, COALESCE(${clean}, ${spam})) * ${DAY_MS}
                WHEN ${clean} IS NULL THEN NULL
                ELSE ${createdAt} + ${clean} * ${DAY_MS} END)`;
}

/** Scalar subquery: expires_at for a submission of form `formId` (SQL expressions). */
export function expiresAtForForm(formId: string, createdAt: string, isSpam: string): string {
  return `(SELECT ${expiresAtSql(createdAt, isSpam)} FROM forms f ${RETENTION_JOINS} WHERE f.id = ${formId})`;
}

/** SQL: the rows one purge batch deletes. ?1 = JSON array of seq, ?2 = now. */
const DUE_SQL = `seq IN (SELECT value FROM json_each(?1)) AND expires_at <= ?2`;

/**
 * Take a purge batch off the Inbox/Spam badges of its forms (?3, a JSON array). Runs just before the delete in the
 * same transaction with the same condition, so it counts exactly the rows that go, without recounting a big form on
 * every cron run.
 */
const uncountSql = (() => {
  const gone = (spam: 0 | 1) => `(SELECT COUNT(*) FROM submissions WHERE ${DUE_SQL} AND +form_id = forms.id AND +is_spam = ${spam})`;
  return `UPDATE forms SET submission_count = MAX(0, submission_count - ${gone(0)}), spam_count = MAX(0, spam_count - ${gone(1)})
           WHERE id IN (SELECT value FROM json_each(?3))`;
})();

/**
 * Rows that point at submissions by soft reference (delivery log, send claims, autoresponder log, uploads) go with the
 * submission. `ids` is a JSON array of submissions.id. Shared by the retention and deleted-data purges.
 */
export function submissionLogDeletes(env: Env, ids: string): D1PreparedStatement[] {
  return [
    env.DB.prepare(`DELETE FROM deliveries WHERE submission_id IN (SELECT value FROM json_each(?1))`).bind(ids),
    env.DB.prepare(`DELETE FROM notification_sends WHERE submission_id IN (SELECT value FROM json_each(?1))`).bind(ids),
    env.DB.prepare(`DELETE FROM autoresponder_sends WHERE submission_id IN (SELECT value FROM json_each(?1))`).bind(ids),
    env.DB.prepare(`DELETE FROM submission_notes WHERE submission_id IN (SELECT value FROM json_each(?1))`).bind(ids), // W1-C
    // Files go with their submission: due now, so purgeExpiredUploads (src/server/uploads) deletes the R2 objects, then the rows.
    env.DB.prepare(`UPDATE uploads SET expires_at = 0 WHERE submission_id IN (SELECT value FROM json_each(?1))`).bind(ids),
  ];
}

interface Candidate {
  seq: number;
  id: string;
  form_id: string;
  due: number | null;
}

/**
 * One bounded purge batch: the oldest rows whose stored expires_at has passed. Each candidate is re-checked
 * against the form's and plan's current retention, so a longer retention set after insert (or a plan upgrade)
 * keeps the row and corrects its expires_at instead of deleting it. Idempotent: running it twice deletes nothing twice.
 */
export async function purgeExpiredBatch(env: Env, now = Date.now(), limit = PURGE_BATCH) {
  const { results } = await env.DB.prepare(
    `SELECT s.seq, s.id, s.form_id, ${expiresAtSql("s.created_at", "s.is_spam")} AS due
       FROM (SELECT seq, id, form_id, created_at, is_spam FROM submissions
              WHERE expires_at IS NOT NULL AND expires_at <= ?1 ORDER BY expires_at LIMIT ?2) s
       LEFT JOIN forms f ON f.id = s.form_id ${RETENTION_JOINS}`,
  )
    .bind(now, limit)
    .all<Candidate>();

  const expired = results.filter((r) => r.due !== null && r.due <= now);
  const kept = results.filter((r) => r.due === null || r.due > now);
  const stmts: D1PreparedStatement[] = [];

  if (kept.length) {
    const fixes = JSON.stringify(kept.map((r) => ({ s: r.seq, d: r.due })));
    stmts.push(
      env.DB.prepare(
        `UPDATE submissions
            SET expires_at = (SELECT json_extract(j.value, '$.d') FROM json_each(?1) j WHERE json_extract(j.value, '$.s') = submissions.seq)
          WHERE seq IN (SELECT json_extract(value, '$.s') FROM json_each(?1))`,
      ).bind(fixes),
    );
  }
  let deleted = 0;
  if (expired.length) {
    const seqs = JSON.stringify(expired.map((r) => r.seq));
    const ids = JSON.stringify(expired.map((r) => r.id));
    const forms = JSON.stringify([...new Set(expired.map((r) => r.form_id))]);
    stmts.push(
      ...submissionLogDeletes(env, ids),
      env.DB.prepare(uncountSql).bind(seqs, now, forms),
      env.DB.prepare(`DELETE FROM submissions WHERE ${DUE_SQL}`).bind(seqs, now),
    );
  }
  if (stmts.length) {
    const out = await env.DB.batch(stmts);
    if (expired.length) deleted = out[out.length - 1]?.meta?.changes ?? expired.length;
  }
  return { scanned: results.length, deleted, corrected: kept.length };
}

/** Cron entry point: a few bounded batches, stopping early once a batch comes back short. */
export async function purgeExpiredSubmissions(env: Env, now = Date.now(), maxBatches = PURGE_MAX_BATCHES, limit = PURGE_BATCH) {
  let deleted = 0;
  let corrected = 0;
  for (let i = 0; i < maxBatches; i++) {
    const r = await purgeExpiredBatch(env, now, limit);
    deleted += r.deleted;
    corrected += r.corrected;
    if (r.scanned < limit) break;
  }
  return { deleted, corrected };
}
