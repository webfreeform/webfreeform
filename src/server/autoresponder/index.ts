import { featureLimits } from "../app/features";
import { autoresponderTextProblem } from "../app/validation";
import { hmacHex } from "../crypto";
import type { Env, Job, JobOutcome, PendingSubmission } from "../env";
import { autoresponderOffEmail, autoresponseEmail } from "../email/templates/autoresponse";
import { DELIVERABLE_SQL, FORM_SENDS_SQL } from "../forms";
import { newId } from "../ids";
import { sendEmail, senderDisplayName, type SendResult } from "../mailer";
import { looksLikeEmail } from "../parse";
import { isBlockedEmail } from "../spam";
import { autoresponderBlockUrl, emailLinkOrigin } from "../unsubscribe";

/**
 * Autoresponder (WP1, docs/plan/11-feature-parity.md 1.4, T03, R-MAIL-10).
 *
 * Guardrails, all checked in the queue job right before sending:
 * - off by default; the form must have it on, the plan must allow it, and (requireCaptcha) the form must have a
 *   captcha, so a bot cannot type strangers' addresses in;
 * - only clean submissions (the consumer never calls us for spam) and only to the submission's `email` field;
 * - never to a suppressed address, an address any owner's notifications bounced or got a complaint from, an
 *   address this owner's notifications were unsubscribed from, a role address (abuse@, postmaster@, ...) or a
 *   domain on the platform's blocked email-domain list (disposable providers);
 * - caps, counted on autoresponder_sends inside one INSERT ... SELECT so two jobs cannot both pass:
 *   the form's daily cap (≤ plan cap), 1 per address per form per 24 h, 3 per address per 24 h on the instance;
 * - one row per submission (unique index), so a redelivered job never sends twice;
 * - our fixed layout with the owner's subject and intro only; footer with "Not you? Block these emails"
 *   (/ar/:token), which adds a global suppression and switches the form's autoresponder off (first complaint);
 * - each autoresponse counts 1:1 toward usage.emails_sent.
 */

const DAY_MS = 86_400_000;
/** A 'claimed' row older than this with no outcome is a crashed attempt; a retry may take it over. */
const CLAIM_STALE_MS = 10 * 60_000;
/** Temporary send failures are retried this many times, then the autoresponse is marked failed. */
export const AUTORESPOND_MAX_ATTEMPTS = 3;

/** Local parts that belong to mail systems or teams, never a person who filled in a form. */
const ROLE_LOCAL_PARTS = new Set([
  "abuse",
  "postmaster",
  "hostmaster",
  "mailer-daemon",
  "noreply",
  "no-reply",
  "donotreply",
  "do-not-reply",
  "bounce",
  "bounces",
  "root",
  "security",
  "spam",
]);

export function isRoleAddress(email: string): boolean {
  const local = email.slice(0, email.lastIndexOf("@")).toLowerCase().split("+")[0]!;
  return ROLE_LOCAL_PARTS.has(local);
}

/** HMAC of the lowercased address: the cap log never holds third-party addresses in clear. */
export const autoresponderEmailHash = (env: Env, email: string) => hmacHex(env, `ar-email:v1:${email.trim().toLowerCase()}`);

/** Called by the consumer after a clean submission is stored (never for spam). One read; one job when the form has it on. */
export async function enqueueAutoresponder(env: Env, s: PendingSubmission): Promise<void> {
  if (s.isSpam || !s.email || !looksLikeEmail(s.email)) return;
  const form = await env.DB.prepare(`SELECT autoresponder_enabled FROM forms WHERE id = ?1 AND deleted_at IS NULL`)
    .bind(s.formId)
    .first<{ autoresponder_enabled: number }>();
  if (form?.autoresponder_enabled !== 1) return;
  await env.JOBS.send({ t: "autorespond", submissionId: s.id, formId: s.formId, origin: s.linkOrigin ?? null });
}

interface Row {
  owner_id: string;
  source: string | null;
  is_spam: number;
  email: string | null;
  form_name: string;
  website: string | null;
  form_status: string;
  from_name: string | null;
  captcha_provider: string;
  ar_enabled: number;
  ar_from_name: string | null;
  ar_subject: string | null;
  ar_message: string | null;
  ar_reply_to: string | null;
  ar_cap: number | null;
  plan: string | null;
  created_at: number;
}

export type SkipReason =
  | "disabled"
  | "plan"
  | "no_captcha"
  | "no_email"
  | "role_address"
  | "blocked_domain"
  | "suppressed"
  | "cap:form"
  | "cap:address_form"
  | "cap:address";

/** Record a decision for a submission that was not sent (idempotent on submission_id). */
async function recordSkip(env: Env, row: { formId: string; ownerId: string; submissionId: string; emailHash: string }, reason: SkipReason) {
  await env.DB.prepare(
    `INSERT INTO autoresponder_sends (id, form_id, owner_id, submission_id, email_hash, status, reason, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 'skipped', ?6, ?7) ON CONFLICT(submission_id) DO NOTHING`,
  )
    .bind(newId("ars"), row.formId, row.ownerId, row.submissionId, row.emailHash, reason, Date.now())
    .run();
}

/** Why this address may not get an autoresponse right now, or null. */
async function addressProblem(env: Env, ownerId: string, email: string, now: number): Promise<SkipReason | null> {
  if (isRoleAddress(email)) return "role_address";
  if (await isBlockedEmail(env, email)) return "blocked_domain";
  const suppressed = await env.DB.prepare(
    `SELECT 1 AS x FROM suppressions WHERE email = ?1 AND (expires_at IS NULL OR expires_at > ?2)
     UNION ALL
     SELECT 1 FROM recipient_addresses WHERE email = ?1 AND (bounced_at IS NOT NULL OR complained_at IS NOT NULL)
     UNION ALL
     SELECT 1 FROM recipient_addresses WHERE email = ?1 AND owner_id = ?3 AND unsubscribed_at IS NOT NULL
     LIMIT 1`,
  )
    .bind(email, now, ownerId)
    .first();
  return suppressed ? "suppressed" : null;
}

/**
 * Claim the send for this submission only while every cap still has room. One statement, so it is atomic in D1:
 * two jobs for the same address cannot both pass the per-address cap. Returns the row id, or null when a cap is
 * full or the submission already has a row.
 */
async function claimWithinCaps(
  env: Env,
  p: { formId: string; ownerId: string; submissionId: string; emailHash: string; formCap: number; perAddressForm: number; perAddress: number; now: number },
): Promise<string | null> {
  const id = newId("ars", p.now);
  const since = p.now - DAY_MS;
  const row = await env.DB.prepare(
    `INSERT INTO autoresponder_sends (id, form_id, owner_id, submission_id, email_hash, status, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, 'claimed', ?6
      WHERE (SELECT COUNT(*) FROM autoresponder_sends WHERE form_id = ?2 AND created_at > ?7 AND status IN ('claimed', 'sent')) < ?8
        AND (SELECT COUNT(*) FROM autoresponder_sends WHERE email_hash = ?5 AND form_id = ?2 AND created_at > ?7 AND status IN ('claimed', 'sent')) < ?9
        AND (SELECT COUNT(*) FROM autoresponder_sends WHERE email_hash = ?5 AND created_at > ?7 AND status IN ('claimed', 'sent')) < ?10
     ON CONFLICT(submission_id) DO NOTHING RETURNING id`,
  )
    .bind(id, p.formId, p.ownerId, p.submissionId, p.emailHash, p.now, since, p.formCap, p.perAddressForm, p.perAddress)
    .first<{ id: string }>();
  return row?.id ?? null;
}

/** Which cap is full (for the skip reason). */
async function fullCap(
  env: Env,
  p: { formId: string; emailHash: string; formCap: number; perAddressForm: number; perAddress: number; now: number },
): Promise<SkipReason> {
  const since = p.now - DAY_MS;
  const c = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM autoresponder_sends WHERE form_id = ?1 AND created_at > ?3 AND status IN ('claimed', 'sent')) AS form_n,
       (SELECT COUNT(*) FROM autoresponder_sends WHERE email_hash = ?2 AND form_id = ?1 AND created_at > ?3 AND status IN ('claimed', 'sent')) AS addr_form_n,
       (SELECT COUNT(*) FROM autoresponder_sends WHERE email_hash = ?2 AND created_at > ?3 AND status IN ('claimed', 'sent')) AS addr_n`,
  )
    .bind(p.formId, p.emailHash, since)
    .first<{ form_n: number; addr_form_n: number; addr_n: number }>();
  if ((c?.form_n ?? 0) >= p.formCap) return "cap:form";
  if ((c?.addr_form_n ?? 0) >= p.perAddressForm) return "cap:address_form";
  return "cap:address";
}

const siteHostOf = (website: string | null): string | null => {
  if (!website) return null;
  try {
    const u = new URL(website);
    return u.protocol === "https:" || u.protocol === "http:" ? u.hostname : null;
  } catch {
    return null;
  }
};

export async function handleAutorespondJob(env: Env, job: Extract<Job, { t: "autorespond" }>, attempts = 1): Promise<JobOutcome> {
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT s.owner_id, s.source, s.is_spam, s.email, s.created_at,
            f.name AS form_name, f.website, f.status AS form_status, f.from_name, f.captcha_provider,
            f.autoresponder_enabled AS ar_enabled, f.autoresponder_from_name AS ar_from_name,
            f.autoresponder_subject AS ar_subject, f.autoresponder_message AS ar_message,
            f.autoresponder_reply_to AS ar_reply_to, f.autoresponder_daily_cap AS ar_cap,
            u.plan
       FROM submissions s JOIN forms f ON f.id = s.form_id JOIN users u ON u.id = f.owner_id
      WHERE s.id = ?1 AND s.form_id = ?2 AND ${FORM_SENDS_SQL}`,
  )
    .bind(job.submissionId, job.formId)
    .first<Row>();
  if (!row || row.is_spam === 1 || !row.email) return "done";
  const email = row.email.trim().toLowerCase();
  if (!looksLikeEmail(email)) return "done";
  const emailHash = await autoresponderEmailHash(env, email);
  const ids = { formId: job.formId, ownerId: row.owner_id, submissionId: job.submissionId, emailHash };

  const limits = featureLimits(row.plan).autoresponder;
  // Stricter than the owner's own notifications: a paused form writes to no visitor either.
  if (row.ar_enabled !== 1 || row.form_status !== "active") {
    await recordSkip(env, ids, "disabled");
    return "done";
  }
  if (!limits.enabled || limits.dailyCapPerForm < 1) {
    await recordSkip(env, ids, "plan");
    return "done";
  }
  // The form's captcha only guards /submit: a /v1 submission (API key, no captcha) never gets an autoresponse.
  if (limits.requireCaptcha && (!row.captcha_provider || row.captcha_provider === "none" || row.source === "api")) {
    await recordSkip(env, ids, "no_captcha");
    return "done";
  }
  // The settings API refuses links in these, but re-check: never send owner text that fails the rule.
  const subject = row.ar_subject?.trim() ?? "";
  if (!subject || autoresponderTextProblem(subject) || (row.ar_message && autoresponderTextProblem(row.ar_message))) {
    await recordSkip(env, ids, "disabled");
    return "done";
  }
  const problem = await addressProblem(env, row.owner_id, email, now);
  if (problem) {
    await recordSkip(env, ids, problem);
    return "done";
  }

  // Redelivery: a row for this submission already exists. Take over only a stale claim from a crashed attempt.
  const existing = await env.DB.prepare(`SELECT id, status, created_at FROM autoresponder_sends WHERE submission_id = ?1`)
    .bind(job.submissionId)
    .first<{ id: string; status: string; created_at: number }>();
  let claimId: string | null = null;
  if (existing) {
    if (existing.status !== "claimed") return "done";
    if (existing.created_at > now - CLAIM_STALE_MS) return { retryAfterSeconds: 60 };
    const taken = await env.DB.prepare(
      `UPDATE autoresponder_sends SET created_at = ?2 WHERE id = ?1 AND status = 'claimed' AND created_at = ?3 RETURNING id`,
    )
      .bind(existing.id, now, existing.created_at)
      .first<{ id: string }>();
    if (!taken) return "done";
    claimId = taken.id;
  } else {
    const caps = {
      formCap: Math.max(1, Math.min(row.ar_cap ?? limits.dailyCapPerForm, limits.dailyCapPerForm)),
      perAddressForm: limits.perAddressPerFormPerDay,
      perAddress: limits.perAddressPerDay,
      now,
    };
    claimId = await claimWithinCaps(env, { ...ids, ...caps });
    if (!claimId) {
      const again = await env.DB.prepare(`SELECT 1 AS x FROM autoresponder_sends WHERE submission_id = ?1`).bind(job.submissionId).first();
      if (again) return "done"; // another attempt claimed it a moment ago
      await recordSkip(env, ids, await fullCap(env, { ...ids, ...caps }));
      return "done";
    }
  }

  // From here on the claim must end as sent, as failed, or handed back: an error counts as a failed send.
  const result = await sendAutoresponse(env, job, row, email, subject).catch((err): SendResult => {
    console.error("Autoresponse failed", err instanceof Error ? err.message : String(err));
    return { ok: false, permanent: false, error: "error" };
  });
  if (result.ok) {
    try {
      await env.DB.batch([
        env.DB.prepare(`UPDATE autoresponder_sends SET status = 'sent', reason = NULL WHERE id = ?1`).bind(claimId),
        env.DB.prepare(
          `INSERT INTO usage (owner_id, month, emails_sent, updated_at) VALUES (?1, ?2, 1, ?3)
           ON CONFLICT(owner_id, month) DO UPDATE SET emails_sent = emails_sent + 1, updated_at = excluded.updated_at`,
        ).bind(row.owner_id, new Date(row.created_at).toISOString().slice(0, 7), Date.now()),
      ]);
    } catch (err) {
      console.error("Recording an autoresponse failed", err instanceof Error ? err.message : String(err));
    }
    return "done";
  }
  if (result.permanent || attempts >= AUTORESPOND_MAX_ATTEMPTS) {
    await env.DB.prepare(`UPDATE autoresponder_sends SET status = 'failed', reason = ?2 WHERE id = ?1`)
      .bind(claimId, result.permanent ? "bounced" : "send_error")
      .run();
    return "done";
  }
  // Temporary failure: hand the claim back (stale) so the retry can take it at once.
  await env.DB.prepare(`UPDATE autoresponder_sends SET created_at = 0 WHERE id = ?1 AND status = 'claimed'`).bind(claimId).run();
  return { retryAfterSeconds: 60 * attempts };
}

/** Build the autoresponse and hand it to the mail service. */
async function sendAutoresponse(env: Env, job: Extract<Job, { t: "autorespond" }>, row: Row, email: string, subject: string): Promise<SendResult> {
  // Reply-To only if it is still one of the owner's verified, deliverable linked emails.
  let replyTo: string | undefined;
  if (row.ar_reply_to) {
    const ok = await env.DB.prepare(
      `SELECT 1 AS x FROM recipient_addresses a WHERE a.owner_id = ?1 AND a.email = ?2 AND ${DELIVERABLE_SQL}`,
    )
      .bind(row.owner_id, row.ar_reply_to)
      .first();
    if (ok && looksLikeEmail(row.ar_reply_to)) replyTo = row.ar_reply_to;
  }

  const origin = emailLinkOrigin(env, job.origin ?? null);
  const blockUrl = origin ? await autoresponderBlockUrl(env, origin, job.formId, email) : null;
  const mail = autoresponseEmail({
    appName: env.APP_NAME,
    subject,
    intro: row.ar_message,
    formName: autoresponderTextProblem(row.form_name) ? null : row.form_name,
    siteHost: siteHostOf(row.website),
    blockUrl,
  });
  return sendEmail(env, {
    from: { email: env.MAIL_FROM, name: senderDisplayName(row.ar_from_name, row.from_name, env.APP_NAME) },
    to: email,
    replyTo,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    headers: {
      "Auto-Submitted": "auto-replied",
      "X-Entity-Ref-ID": job.submissionId,
      ...(blockUrl && blockUrl.startsWith("https://")
        ? { "List-Unsubscribe": `<${blockUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
        : {}),
    },
  });
}

/**
 * The person who got an autoresponse says they did not ask for it (the /ar block link, or a complaint feed
 * later). Suppress the address everywhere, mark this form's log rows, and switch the form's autoresponder off at
 * the first complaint (T03), telling the owner once.
 */
export async function blockAutoresponderAddress(env: Env, formId: string, email: string, now = Date.now()) {
  const addr = email.trim().toLowerCase();
  const hash = await autoresponderEmailHash(env, addr);
  // The form owner's own addresses (a self-test) are never suppressed: that would also stop their notifications.
  const own = await env.DB.prepare(
    `SELECT 1 AS x FROM forms f JOIN users u ON u.id = f.owner_id WHERE f.id = ?1 AND (u.email = ?2 COLLATE NOCASE
        OR EXISTS (SELECT 1 FROM recipient_addresses a WHERE a.owner_id = f.owner_id AND a.email = ?2))`,
  )
    .bind(formId, addr)
    .first();
  const [, , disabled] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `INSERT INTO suppressions (email, reason, detail, expires_at, created_at)
       SELECT ?1, 'manual', 'autoresponder_block', NULL, ?2 WHERE ?3 = 0
       ON CONFLICT(email) DO NOTHING`,
    ).bind(addr, now, own ? 1 : 0),
    env.DB.prepare(`UPDATE autoresponder_sends SET reason = 'blocked' WHERE form_id = ?1 AND email_hash = ?2 AND status = 'sent'`).bind(formId, hash),
    env.DB.prepare(
      `UPDATE forms SET autoresponder_enabled = 0, updated_at = ?2 WHERE id = ?1 AND autoresponder_enabled = 1
       RETURNING name, owner_id`,
    ).bind(formId, now),
  ]);
  const form = disabled?.results[0] as { name: string; owner_id: string } | undefined;
  if (form) await tellOwnerAutoresponderOff(env, form.owner_id, form.name);
  return { disabled: Boolean(form) };
}

async function tellOwnerAutoresponderOff(env: Env, ownerId: string, formName: string) {
  try {
    const owner = await env.DB.prepare(`SELECT email FROM users WHERE id = ?1 AND deleted_at IS NULL`).bind(ownerId).first<{ email: string }>();
    if (!owner?.email) return;
    const dashboard = env.APP_ORIGIN ? new URL(env.APP_ORIGIN).origin : env.APP_HOST ? `https://${env.APP_HOST}` : null;
    const mail = autoresponderOffEmail({ appName: env.APP_NAME, formName, dashboardUrl: dashboard ? `${dashboard}/forms` : null });
    await sendEmail(env, { from: { email: env.MAIL_FROM, name: env.APP_NAME }, to: owner.email, ...mail });
  } catch (err) {
    console.error("Autoresponder-off notice failed", err instanceof Error ? err.message : String(err));
  }
}
