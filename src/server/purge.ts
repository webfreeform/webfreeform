import { stopRenewalsForDeletion } from "./billing";
import type { Env } from "./env";
import { deleteObjects } from "./uploads";
import { sha256Hex } from "./ids";
import { DAY_MS, GRACE_PERIOD_DAYS, PURGE_BATCH, PURGE_MAX_BATCHES, submissionLogDeletes } from "./retention";

/**
 * Deleted-data purge (migrations/0001_init.sql: "Deletes are explicit, ordered and chunked by the purge job").
 *
 * Deleting an account or a form only sets deleted_at. After the grace period this job hard-deletes the data,
 * children before parents, because every FK is NO ACTION. It is bounded per cron run and idempotent: each
 * step deletes whatever is still there, and a form or user row goes last, only once nothing points at it,
 * so a run that stops half-way simply resumes on the next one.
 *
 * Kept on purpose: suppressions (the do-not-send list must outlive the account), verification_sends (rate-limit
 * log, no FK, trimmed by the cron), abuse_reports (evidence; form_id and submission_id are cleared) and dev_outbox.
 */

/** Days between a deletion request and the hard delete. The dashboard (account/Security.tsx) promises 30. */
export { GRACE_PERIOD_DAYS };
/** Accounts and forms finished per 5-minute cron run at most. */
export const PURGE_MAX_USERS = 25;
export const PURGE_MAX_FORMS = 50;

export interface PurgeOptions {
  maxUsers: number;
  maxForms: number;
  /** Rows per chunked delete (submissions, deliveries, uploads). */
  batch: number;
  /** Row budget per run = batch * maxBatches, shared by all chunked deletes. */
  maxBatches: number;
}

const DEFAULTS: PurgeOptions = { maxUsers: PURGE_MAX_USERS, maxForms: PURGE_MAX_FORMS, batch: PURGE_BATCH, maxBatches: PURGE_MAX_BATCHES };

export interface PurgeResult {
  users: number;
  forms: number;
  submissions: number;
}

/** Cron entry point. Purges forms (of expired accounts first, then soft-deleted forms), then the accounts. */
export async function purgeDeletedData(env: Env, now = Date.now(), options: Partial<PurgeOptions> = {}): Promise<PurgeResult> {
  const opts = { ...DEFAULTS, ...options };
  const cutoff = now - GRACE_PERIOD_DAYS * DAY_MS;
  const out: PurgeResult = { users: 0, forms: 0, submissions: 0 };
  const budget = { rows: opts.batch * opts.maxBatches };

  const users = (
    await env.DB.prepare(
      `SELECT id, email FROM users WHERE deleted_at IS NOT NULL AND deleted_at <= ?1 ORDER BY deleted_at, id LIMIT ?2`,
    )
      .bind(cutoff, opts.maxUsers)
      .all<{ id: string; email: string }>()
  ).results;

  const forms: string[] = [];
  if (users.length) {
    const { results } = await env.DB.prepare(
      `SELECT id FROM forms WHERE owner_id IN (SELECT value FROM json_each(?1)) ORDER BY owner_id, id LIMIT ?2`,
    )
      .bind(JSON.stringify(users.map((u) => u.id)), opts.maxForms)
      .all<{ id: string }>();
    forms.push(...results.map((r) => r.id));
  }
  if (forms.length < opts.maxForms) {
    const { results } = await env.DB.prepare(
      `SELECT id FROM forms WHERE deleted_at IS NOT NULL AND deleted_at <= ?1
          AND id NOT IN (SELECT value FROM json_each(?2)) ORDER BY deleted_at, id LIMIT ?3`,
    )
      .bind(cutoff, JSON.stringify(forms), opts.maxForms - forms.length)
      .all<{ id: string }>();
    forms.push(...results.map((r) => r.id));
  }

  for (const form of forms) {
    if (budget.rows <= 0) break;
    const r = await purgeForm(env, form, opts.batch, budget);
    out.submissions += r.submissions;
    if (r.done) out.forms++;
  }

  for (const user of users) {
    if (await purgeUser(env, user, cutoff)) out.users++;
  }
  return out;
}

/**
 * Delete one form's children in chunks while the row budget lasts, then the form row in one batch.
 * Returns done=false when the budget ran out first; the next run carries on.
 */
async function purgeForm(env: Env, form: string, batch: number, budget: { rows: number }) {
  let submissions = 0;

  // 1. submissions (with their soft-linked deliveries and notification_sends rows, as retention does).
  for (;;) {
    const limit = Math.min(batch, budget.rows);
    if (limit <= 0) return { done: false, submissions };
    const { results } = await env.DB.prepare(`SELECT seq, id FROM submissions WHERE form_id = ?1 LIMIT ?2`)
      .bind(form, limit)
      .all<{ seq: number; id: string }>();
    if (results.length) {
      const ids = JSON.stringify(results.map((r) => r.id));
      const seqs = JSON.stringify(results.map((r) => r.seq));
      await env.DB.batch([
        ...submissionLogDeletes(env, ids),
        env.DB.prepare(`DELETE FROM submissions WHERE seq IN (SELECT value FROM json_each(?1))`).bind(seqs),
      ]);
    }
    submissions += results.length;
    budget.rows -= results.length;
    if (results.length < limit) break;
  }

  // 2. deliveries left without a submission (store_submissions = 0, ad-hoc webhooks).
  for (const table of ["deliveries"] as const) {
    for (;;) {
      const limit = Math.min(batch, budget.rows);
      if (limit <= 0) return { done: false, submissions };
      const r = await env.DB.prepare(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE form_id = ?1 LIMIT ?2)`)
        .bind(form, limit)
        .run();
      const n = r.meta?.changes ?? 0;
      budget.rows -= n;
      if (n < limit) break;
    }
  }

  // 3. uploads: the R2 objects first, then the rows (a crash in between only leaves rows to retry).
  for (;;) {
    const limit = Math.min(batch, budget.rows);
    if (limit <= 0) return { done: false, submissions };
    const { results } = await env.DB.prepare(`SELECT id, r2_key FROM uploads WHERE form_id = ?1 LIMIT ?2`)
      .bind(form, limit)
      .all<{ id: string; r2_key: string }>();
    if (results.length) {
      await deleteObjects(env, results.map((r) => r.r2_key));
      await env.DB.prepare(`DELETE FROM uploads WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(results.map((r) => r.id))).run();
    }
    budget.rows -= results.length;
    if (results.length < limit) break;
  }

  // 4. The small per-form tables and the form row, in one transaction. Only a hash of the access key stays
  //    (purged_keys), so /submit can still say "deleted" instead of "invalid key" for a page nobody updated.
  const key = await env.DB.prepare(`SELECT access_key FROM forms WHERE id = ?1`).bind(form).first<{ access_key: string }>();
  await env.DB.batch([
    ...(key
      ? [env.DB.prepare(`INSERT OR IGNORE INTO purged_keys (key_hash, purged_at) VALUES (?1, ?2)`).bind(await sha256Hex(key.access_key.toLowerCase()), Date.now())]
      : []),
    env.DB.prepare(`DELETE FROM deleted_form_hits WHERE form_id = ?1`).bind(form),
    env.DB.prepare(`DELETE FROM form_sites WHERE form_id = ?1`).bind(form),
    env.DB.prepare(`UPDATE abuse_reports SET form_id = NULL, submission_id = NULL WHERE form_id = ?1`).bind(form),
    env.DB.prepare(`DELETE FROM deliveries WHERE form_id = ?1`).bind(form), // normally none left; keeps the FK order safe
    env.DB.prepare(`DELETE FROM integrations WHERE form_id = ?1`).bind(form),
    env.DB.prepare(`DELETE FROM autoresponder_sends WHERE form_id = ?1`).bind(form),
    env.DB.prepare(`DELETE FROM submission_notes WHERE form_id = ?1`).bind(form), // W1-C; normally none left
    env.DB.prepare(`DELETE FROM link_codes WHERE form_id = ?1`).bind(form),
    env.DB.prepare(`DELETE FROM digest_runs WHERE form_id = ?1`).bind(form),
    env.DB.prepare(`DELETE FROM form_recipients WHERE form_id = ?1`).bind(form),
    env.DB.prepare(`DELETE FROM forms WHERE id = ?1`).bind(form),
  ]);
  return { done: true, submissions };
}

/** Delete an account once all its forms are gone. Returns true when the user row was deleted. */
async function purgeUser(env: Env, user: { id: string; email: string }, cutoff: number) {
  const left = await env.DB.prepare(`SELECT 1 AS x FROM forms WHERE owner_id = ?1 LIMIT 1`).bind(user.id).first();
  if (left) return false;
  // The purge deletes our record of the subscription, so it waits until nothing will charge this person again.
  if (!(await stopRenewalsForDeletion(env, user.id))) return false;
  const addresses = `SELECT id FROM recipient_addresses WHERE owner_id = ?1`;
  const out = await env.DB.batch([
    // Strays: submissions and uploads always sit under one of the owner's forms, so these are normally no-ops.
    env.DB.prepare(`DELETE FROM uploads WHERE owner_id = ?1`).bind(user.id),
    env.DB.prepare(`DELETE FROM submissions WHERE owner_id = ?1`).bind(user.id),
    env.DB.prepare(`DELETE FROM email_tokens WHERE user_id = ?1 OR address_id IN (${addresses})`).bind(user.id),
    env.DB.prepare(`DELETE FROM form_recipients WHERE address_id IN (${addresses})`).bind(user.id),
    env.DB.prepare(`DELETE FROM recipient_addresses WHERE owner_id = ?1`).bind(user.id),
    // MCP OAuth tokens and requests hang off the account's grants (api_keys rows of kind 'oauth').
    env.DB.prepare(`DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM api_keys WHERE user_id = ?1)`).bind(user.id),
    env.DB.prepare(`DELETE FROM oauth_requests WHERE user_id = ?1`).bind(user.id),
    env.DB.prepare(`DELETE FROM api_keys WHERE user_id = ?1`).bind(user.id),
    env.DB.prepare(`DELETE FROM usage WHERE owner_id = ?1`).bind(user.id),
    env.DB.prepare(`DELETE FROM deleted_form_hits WHERE owner_id = ?1`).bind(user.id), // strays; normally gone with each form
    env.DB.prepare(`DELETE FROM form_sites WHERE owner_id = ?1`).bind(user.id),
    // Feature-parity tables (migrations/0010): soft references, so order does not matter.
    env.DB.prepare(`DELETE FROM link_codes WHERE owner_id = ?1 OR user_id = ?1`).bind(user.id),
    env.DB.prepare(`DELETE FROM autoresponder_sends WHERE owner_id = ?1`).bind(user.id),
    env.DB.prepare(`DELETE FROM workspace_members WHERE owner_id = ?1 OR user_id = ?1`).bind(user.id),
    env.DB.prepare(`DELETE FROM workspace_invites WHERE owner_id = ?1`).bind(user.id),
    env.DB.prepare(`DELETE FROM user_preferences WHERE user_id = ?1`).bind(user.id),
    env.DB.prepare(`DELETE FROM owner_email_log WHERE owner_id = ?1`).bind(user.id),
    // Better Auth: sessions, linked sign-in methods (OAuth access/refresh/id tokens) and pending one-time values.
    env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?1`).bind(user.id),
    env.DB.prepare(`DELETE FROM accounts WHERE user_id = ?1`).bind(user.id),
    env.DB.prepare(
      `DELETE FROM verifications
        WHERE identifier = ?2 COLLATE NOCASE OR value = ?1 OR value = ?2 COLLATE NOCASE
           OR (json_valid(value) AND (lower(json_extract(value, '$.email')) = lower(?2) OR json_extract(value, '$.userId') = ?1))`,
    ).bind(user.id, user.email),
    env.DB.prepare(`DELETE FROM users WHERE id = ?1 AND deleted_at IS NOT NULL AND deleted_at <= ?2`).bind(user.id, cutoff),
  ]);
  return (out[out.length - 1]?.meta?.changes ?? 0) > 0;
}
