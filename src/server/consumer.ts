import { enqueueAutoresponder, handleAutorespondJob } from "./autoresponder";
import type { Env, Job, JobOutcome, PendingSubmission } from "./env";
import { enqueueIntegrationDeliveries, handleDeliverJob } from "./integrations/deliver";
import { attachUploads, listSubmissionAttachments } from "./uploads";
import { deliverableRecipients } from "./forms";
import { recordSiteMessage } from "./formSites";
import { looksLikeEmail } from "./parse";
import { defaultSenderName, sendEmail, senderDisplayName } from "./mailer";
import { featureLimits, type EmailTemplate } from "./app/features";
import {
  defaultNotificationSubject,
  notificationSubject,
  renderNotification,
  testSubject,
  type NotificationAttachment,
} from "./email/templates/notification";
import { LIMIT_SQL, onUsageCounted } from "./quota";
import { expiresAtForForm } from "./retention";
import { emailLinkOrigin, listUnsubscribeHeaders, unsubscribeUrl } from "./unsubscribe";
import { checkFormAi, checkFormRules, loadSpamContext } from "./spamRules";
import { handleDigestJob } from "./notifications/digest";
import { instantTargets, routingRecipients, type RoutingRecipient } from "./notifications/rules";
import { dashboardOrigin, submissionDashboardUrl, submissionSpamUrl } from "./notifications/links";
import { contextRows, isDashboardTest, readSourceMeta } from "./notifications/context";

const month = (ms: number) => new Date(ms).toISOString().slice(0, 7);

/**
 * Spam is stored for review but never counts toward the quota, so it needs its own ceiling: past this many spam
 * rows in a month, further spam for that owner is dropped instead of stored. Stops anyone with a public access
 * key from filling the shared database with "casino" posts.
 */
export const SPAM_MONTHLY_CAP = 1_000;
/**
 * Clean submissions one IP (IPv6: one /64) may make to one form in 24 hours. Past it, submissions go to the spam
 * folder: kept for the owner to see, never emailed, not counted. Makes burning an owner's monthly quota with a
 * public access key need many networks instead of one script.
 */
export const IP_DAILY_CAP_PER_FORM = 50;
const DAY_MS = 86_400_000;
/** A notify claim older than this with no sent_at is treated as a crashed attempt and may be taken over. */
const CLAIM_STALE_MS = 10 * 60_000;

export async function handleQueue(batch: MessageBatch<Job>, env: Env) {
  for (const msg of batch.messages) {
    try {
      const job = msg.body;
      if (job.t === "ingest") await ingest(env, job.submission);
      else if (job.t === "notify") {
        const outcome = await notify(env, job);
        if (outcome === "retry") {
          msg.retry({ delaySeconds: Math.min(600, 10 * 2 ** msg.attempts) });
          continue;
        }
      } else if (job.t === "deliver" || job.t === "autorespond" || job.t === "digest") {
        const outcome: JobOutcome =
          job.t === "deliver"
            ? await handleDeliverJob(env, job, msg.attempts)
            : job.t === "digest"
              ? await handleDigestJob(env, job)
              : await handleAutorespondJob(env, job, msg.attempts);
        if (outcome !== "done") {
          msg.retry({ delaySeconds: Math.max(1, Math.min(43_200, Math.round(outcome.retryAfterSeconds))) });
          continue;
        }
      } else {
        console.error("Unknown job type", (job as { t?: unknown }).t);
      }
      msg.ack();
    } catch (err) {
      console.error("Job failed", err);
      msg.retry({ delaySeconds: Math.min(600, 10 * 2 ** msg.attempts) });
    }
  }
}

/** Store the submission (idempotent on id), count usage, then fan out one email job per recipient. */
async function ingest(env: Env, s: PendingSubmission) {
  let isSpam = s.isSpam;
  let spamReason = s.spamReason;
  // The owner's own spam rules (src/server/spamRules.ts): block lists and the duplicate filter. Fails open.
  const rules = isSpam ? null : await loadSpamContext(env, s.formId);
  if (rules) {
    const hit = await checkFormRules(env, rules, s);
    if (hit) {
      isSpam = true;
      spamReason = hit;
    }
  }
  if (!isSpam && s.ipHash) {
    const recent = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM submissions WHERE form_id = ?1 AND ip_hash = ?2 AND created_at > ?3 AND is_spam = 0`,
    )
      .bind(s.formId, s.ipHash, s.createdAt - DAY_MS)
      .first<{ n: number }>();
    if ((recent?.n ?? 0) >= IP_DAILY_CAP_PER_FORM) {
      isSpam = true;
      spamReason = "rate:ip_daily";
    }
  }
  // AI check (on by default), last: only for submissions that passed every other check. Fails open.
  if (!isSpam && rules) {
    const hit = await checkFormAi(env, rules, s);
    if (hit) {
      isSpam = true;
      spamReason = hit;
    }
  }
  if (isSpam) {
    const spam = await env.DB.prepare(`SELECT spam_submissions AS n FROM usage WHERE owner_id = ?1 AND month = ?2`)
      .bind(s.ownerId, month(s.createdAt))
      .first<{ n: number }>();
    if ((spam?.n ?? 0) >= SPAM_MONTHLY_CAP) return; // spam ceiling reached: drop, store nothing
  }

  // expires_at comes from the form's retention, else the plan default (spam: the plan's spam retention).
  const inserted = await env.DB.prepare(
    `INSERT INTO submissions (id, form_id, owner_id, created_at, source, is_spam, spam_reason, email, sender_name,
                              subject, site_url, ip_hash, user_agent, country, fields, from_name, reply_to, ip_address, expires_at, source_meta)
     VALUES (?1, ?2, ?3, ?4, ?18, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ${expiresAtForForm("?2", "?4", "?5")}, ?19)
     ON CONFLICT(id) DO NOTHING RETURNING id`,
  )
    .bind(
      s.id, s.formId, s.ownerId, s.createdAt, isSpam ? 1 : 0, spamReason, s.email, s.senderName,
      s.subject, s.siteUrl, s.ipHash, s.userAgent, s.country, JSON.stringify(s.fields),
      s.fromName ?? null, s.replyTo ?? null, s.ipAddress ?? null, s.source === "api" ? "api" : "form",
      s.sourceMeta ? JSON.stringify(s.sourceMeta) : null,
    )
    .first();
  if (!inserted) return; // redelivered message: already stored and fanned out

  // Files belong to the submission whatever its folder (spam files are deleted with the spam). Never fail the job
  // here: the row is stored, and a retry would return early above.
  await runHook("attachUploads", () => attachUploads(env, s));

  const now = Date.now();
  const m = month(s.createdAt);
  const [, usage, owner] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `UPDATE forms SET submission_count = submission_count + ?2, spam_count = spam_count + ?3,
              last_submission_at = ?4 WHERE id = ?1`,
    ).bind(s.formId, isSpam ? 0 : 1, isSpam ? 1 : 0, s.createdAt),
    // RETURNING gives this ingest its own count, so quota thresholds fire exactly once.
    env.DB.prepare(
      `INSERT INTO usage (owner_id, month, submissions, spam_submissions, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(owner_id, month) DO UPDATE SET submissions = submissions + excluded.submissions,
              spam_submissions = spam_submissions + excluded.spam_submissions, updated_at = excluded.updated_at
       RETURNING submissions`,
    ).bind(s.ownerId, m, isSpam ? 0 : 1, isSpam ? 1 : 0, now),
    env.DB.prepare(
      `SELECT u.email, COALESCE(p.name, 'Free') AS plan_name, ${LIMIT_SQL} AS lim
         FROM users u LEFT JOIN plans p ON p.id = COALESCE(u.plan, 'free') WHERE u.id = ?1`,
    ).bind(s.ownerId),
  ]);

  if (isSpam) return; // spam is stored for review, never emailed, and does not count toward the quota

  await runHook("formSites", () => recordSiteMessage(env, s)); // which websites use the form

  const recipients = await deliverableRecipients(env, s.formId);
  // W1-D routing: conditions pick who gets this submission; daily-digest recipients get it in their digest, never
  // instantly. If the rules cannot be read, fall back to every recipient (the behaviour before W1-D) rather than
  // fail the job: the row is stored, and a retry would return early above and email nobody.
  let instant: { addressId: string }[] = recipients;
  try {
    instant = instantTargets(await routingRecipients(env, s.formId), s.fields);
  } catch (err) {
    console.error("Routing rules lookup failed", err instanceof Error ? err.message : String(err));
  }
  // `ccemail`: only this owner's own verified, deliverable linked emails; anything else is dropped silently (D1).
  let ccField: string[] = [];
  try {
    ccField = await resolveCcField(env, s, new Set(recipients.map((r) => r.addressId)));
  } catch (err) {
    console.error("ccemail lookup failed", err instanceof Error ? err.message : String(err));
  }
  const targets = [...instant.map((r) => r.addressId), ...ccField];
  if (targets.length > 0) {
    await env.JOBS.sendBatch(
      targets.map((addressId) => ({
        body: {
          t: "notify",
          submissionId: s.id,
          formId: s.formId,
          addressId,
          origin: s.linkOrigin ?? null,
          ...(ccField.length ? { ccField } : {}),
        } as Job,
      })),
    );
  }

  // Integrations and the autoresponder: clean submissions only (spam returned above). Each hook enqueues its own
  // jobs; a failure is logged and never fails the ingest.
  await runHook("integrations", () => enqueueIntegrationDeliveries(env, s));
  // A captcha accepted unchecked during a provider outage is not proof of a human: no autoresponse (security review).
  if (!s.captchaUnverified) await runHook("autoresponder", () => enqueueAutoresponder(env, s));

  // Quota flag and 80%/100% owner emails. Never let this fail the job: the submission is stored and fanned out.
  try {
    const used = Number(usage?.results[0]?.submissions ?? 0);
    const o = owner?.results[0] as { email: string | null; plan_name: string; lim: number | null } | undefined;
    if (o) {
      const dashboard = env.APP_ORIGIN ? new URL(env.APP_ORIGIN).origin : env.APP_HOST ? `https://${env.APP_HOST}` : (s.linkOrigin ?? null);
      await onUsageCounted(env, { id: s.ownerId, email: o.email, planName: o.plan_name }, used, o.lim, m, dashboard);
    }
  } catch (err) {
    console.error("Quota check failed", err);
  }
}

/** Run a post-insert hook. Errors are logged without submission data and never fail the ingest. */
async function runHook(name: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (err) {
    console.error(`ingest hook ${name} failed`, err instanceof Error ? err.message : String(err));
  }
}

/** Most addresses one `ccemail` value can add (each must be one of the owner's verified linked emails). */
export const CC_FIELD_MAX = 5;

/**
 * Resolve a submission's `ccemail` value to the owner's linked-email ids: verified, subscribed, not bounced,
 * not suppressed, not already a recipient of the form. Unknown or unverified addresses are dropped without a
 * word, so the field can never mail an address the owner has not confirmed (never an open relay).
 */
export async function resolveCcField(env: Env, s: PendingSubmission, already: Set<string>): Promise<string[]> {
  if (!s.ccRequested) return [];
  const wanted = [
    ...new Set(
      s.ccRequested
        .split(/[\s,;]+/)
        .map((x) => x.trim().toLowerCase())
        .filter((x) => x && looksLikeEmail(x)),
    ),
  ].slice(0, CC_FIELD_MAX);
  if (wanted.length === 0) return [];
  const owner = await env.DB.prepare(`SELECT plan FROM users WHERE id = ?1`).bind(s.ownerId).first<{ plan: string | null }>();
  if (!featureLimits(owner?.plan).notifications.ccBcc) return [];
  const { results } = await env.DB.prepare(
    `SELECT a.id FROM recipient_addresses a JOIN forms f ON f.owner_id = a.owner_id
      WHERE f.id = ?1 AND f.allow_cc_field = 1 AND a.owner_id = ?2
        AND a.email IN (SELECT value FROM json_each(?3))
        AND a.verified_at IS NOT NULL AND a.unsubscribed_at IS NULL AND a.bounced_at IS NULL AND a.complained_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM suppressions x WHERE x.email = a.email AND (x.expires_at IS NULL OR x.expires_at > ?4))
      ORDER BY a.id`,
  )
    .bind(s.formId, s.ownerId, JSON.stringify(wanted), Date.now())
    .all<{ id: string }>();
  return results.map((r) => r.id).filter((id) => !already.has(id));
}

/** A `ccemail` address at send time: still the form owner's deliverable linked email, and the form still allows the field. */
async function ccFieldRecipient(env: Env, formId: string, addressId: string) {
  const row = await env.DB.prepare(
    `SELECT a.id, a.email FROM recipient_addresses a JOIN forms f ON f.owner_id = a.owner_id
      WHERE f.id = ?1 AND a.id = ?2 AND f.allow_cc_field = 1
        AND a.verified_at IS NOT NULL AND a.unsubscribed_at IS NULL AND a.bounced_at IS NULL AND a.complained_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM suppressions x WHERE x.email = a.email AND (x.expires_at IS NULL OR x.expires_at > ?3))`,
  )
    .bind(formId, addressId, Date.now())
    .first<{ id: string; email: string }>();
  return row ? { addressId: row.id, email: row.email } : null;
}

/**
 * The Cc line shown on every copy: the form's deliverable Cc recipients that this submission is routed to
 * (instant delivery only), plus this submission's `ccemail` addresses. Bcc recipients are never listed. Each address still gets its own copy (own unsubscribe link):
 * Cloudflare Email Sending only sets a Cc header by really sending to those addresses.
 */
async function ccListFor(env: Env, routing: readonly RoutingRecipient[], fields: Record<string, string>, formId: string, ccField: string[]): Promise<string[]> {
  // W1-D: only Cc recipients that get this submission now (routed, instant) are listed.
  const out = instantTargets(routing, fields)
    .filter((r) => r.delivery === "cc")
    .map((r) => r.email);
  for (const id of ccField) {
    const r = await ccFieldRecipient(env, formId, id);
    if (r && !out.includes(r.email)) out.push(r.email);
  }
  return out;
}

/** Stable, made-up thread root per (form, recipient): every notification refers to it, so mail clients group them. */
export function threadRoot(env: Pick<Env, "MAIL_FROM">, formId: string, addressId: string): string {
  const domain = (env.MAIL_FROM.split("@")[1] ?? "webfreeform.invalid").replace(/[^A-Za-z0-9.-]/g, "");
  return `<thread.${formId}.${addressId}@${domain}>`;
}

/** Short reference appended to the subject when grouping is off, so Gmail never folds two submissions together. */
export const subjectRef = (submissionId: string) => `#${submissionId.slice(-6).toUpperCase()}`;

/** Send one notification to one recipient, re-checking consent in D1 first (the KV cache may be stale). */
async function notify(env: Env, job: Extract<Job, { t: "notify" }>): Promise<"done" | "retry"> {
  const { submissionId, formId, addressId } = job;
  const ccField = Array.isArray(job.ccField) ? job.ccField.slice(0, CC_FIELD_MAX) : [];
  let recipient: { addressId: string; email: string } | null = (await deliverableRecipients(env, formId, addressId))[0] ?? null;
  if (!recipient && ccField.includes(addressId)) recipient = await ccFieldRecipient(env, formId, addressId);
  if (!recipient) return "done"; // unverified, unsubscribed, bounced or suppressed since enqueue: never send
  // W1-D: the recipient switched to the daily digest after this job was queued. The digest lists the submission
  // (it has no notification_sends row), so sending it now as well would mail it twice.
  const routing = await routingRecipients(env, formId);
  if (!ccField.includes(addressId) && routing.find((r) => r.addressId === addressId)?.frequency === "daily") return "done";

  const row = await env.DB.prepare(
    `SELECT s.fields, s.subject, s.created_at, s.email, s.sender_name, s.from_name AS sub_from_name, s.reply_to, s.ip_address,
            f.name AS form_name, f.from_name, f.reply_to AS form_reply_to, f.intro_text, f.email_template, f.email_grouping,
            f.show_visitor_ip, f.custom_template, u.plan, s.site_url, f.email_show_empty, f.email_context
       FROM submissions s JOIN forms f ON f.id = s.form_id LEFT JOIN users u ON u.id = f.owner_id
      WHERE s.id = ?1 AND s.form_id = ?2`,
  )
    .bind(submissionId, formId)
    .first<{
      fields: string; subject: string | null; created_at: number; email: string | null; sender_name: string | null;
      sub_from_name: string | null; reply_to: string | null; ip_address: string | null; form_name: string; from_name: string | null;
      form_reply_to: string | null; intro_text: string | null; email_template: string | null; email_grouping: number;
      show_visitor_ip: number; custom_template: string | null; plan: string | null;
      site_url: string | null; email_show_empty: number; email_context: number;
    }>();
  if (!row) return "done"; // deleted before we got to it

  // One email per recipient: claim (submission, address) before sending. A redelivered job finds the claim.
  const claim = await claimSend(env, submissionId, addressId);
  if (claim !== "claimed") return claim;

  const limits = featureLimits(row.plan).notifications;
  const fields = JSON.parse(row.fields) as Record<string, string>;
  // Per-recipient one-click unsubscribe (RFC 8058): header pair plus a visible footer link.
  const origin = emailLinkOrigin(env, job.origin ?? null);
  const unsubUrl = origin ? await unsubscribeUrl(env, origin, addressId) : null;
  const template = (limits.templates as readonly string[]).includes(row.email_template ?? "") ? (row.email_template as EmailTemplate) : "table";

  let attachments: NotificationAttachment[] = [];
  try {
    attachments = (await listSubmissionAttachments(env, submissionId, origin)).map((a) => ({ filename: a.filename, size: a.size, url: a.downloadUrl }));
  } catch (err) {
    console.error("Listing attachments failed", err instanceof Error ? err.message : String(err));
  }
  const ccList = limits.ccBcc ? await ccListFor(env, routing, fields, formId, ccField) : [];
  const dashboard = dashboardOrigin(env);
  const grouping = limits.emailGrouping && row.email_grouping === 1;
  // Gmail threads only on an identical subject: with grouping on, the default subject leaves out the sender's name.
  const base = row.subject ?? defaultNotificationSubject(row.form_name, row.sender_name, grouping);
  const plainSubject = notificationSubject(base, fields);
  // W1-E: the dashboard's "Send test submission" posts from our own dashboard host.
  const isTest = isDashboardTest(row.site_url, dashboard);
  const subject = (isTest ? testSubject : (x: string) => x)(grouping ? plainSubject : `${plainSubject} ${subjectRef(submissionId)}`);
  const thread = grouping ? threadRoot(env, formId, addressId) : null;
  const replyTo = pickReplyTo(row.reply_to, row.form_reply_to, row.email);
  const context = row.email_context === 1 ? contextRows(row.site_url, await readSourceMeta(env, submissionId)) : null;

  const { text, html } = renderNotification({
    appName: env.APP_NAME,
    formName: row.form_name,
    fields,
    submittedAt: row.created_at,
    unsubscribeUrl: unsubUrl,
    template,
    introText: limits.introText ? row.intro_text : null,
    visitorIp: limits.visitorIp && row.show_visitor_ip === 1 ? row.ip_address : null,
    attachments,
    ccList,
    customHtml: template === "custom" && limits.customTemplate ? row.custom_template : null,
    dashboardUrl: dashboard ? submissionDashboardUrl(dashboard, formId, submissionId) : null,
    submissionId,
    showEmpty: row.email_show_empty === 1,
    // The Reply link writes to the submitter (their `replyto` field, else their email), never the form's fixed reply-to.
    replyEmail: pickReplyTo(row.reply_to, row.email) ?? null,
    subject: plainSubject,
    spamUrl: dashboard ? submissionSpamUrl(dashboard, formId, submissionId) : null,
    context,
  });

  const result = await sendEmail(env, {
    // The address is always ours; only the display name can come from the submission or the form.
    from: { email: env.MAIL_FROM, name: senderDisplayName(row.sub_from_name, row.from_name, defaultSenderName(row.form_name, env.APP_NAME), env.APP_NAME) },
    to: recipient.email,
    replyTo,
    subject,
    text,
    html,
    headers: {
      "X-Entity-Ref-ID": submissionId,
      // W1-E: stable ids for mail filters. Both are our own generated ids (no visitor data in headers).
      "X-WebfreeForm-Form-ID": formId,
      "X-WebfreeForm-Submission-ID": submissionId,
      ...(thread ? { "In-Reply-To": thread, References: thread } : {}),
      ...(unsubUrl ? listUnsubscribeHeaders(unsubUrl) : {}),
    },
  });
  if (result.ok) {
    // Record the send first. Nothing after this line may make the job retry, or the recipient gets it twice.
    try {
      await env.DB.batch([
        env.DB.prepare(`UPDATE notification_sends SET sent_at = ?3 WHERE submission_id = ?1 AND address_id = ?2`).bind(
          submissionId,
          addressId,
          Date.now(),
        ),
        env.DB.prepare(
          `UPDATE usage SET emails_sent = emails_sent + 1, updated_at = ?3 WHERE owner_id = (SELECT owner_id FROM forms WHERE id = ?1) AND month = ?2`,
        ).bind(formId, month(row.created_at), Date.now()),
      ]);
    } catch (err) {
      console.error("Recording a sent notification failed", err);
    }
    return "done";
  }
  if (result.permanent) {
    await env.DB.batch([
      env.DB.prepare(`UPDATE recipient_addresses SET bounced_at = ?2 WHERE id = ?1`).bind(addressId, Date.now()),
      // Keep the claim so a redelivery does not try this address again.
      env.DB.prepare(`UPDATE notification_sends SET sent_at = -1 WHERE submission_id = ?1 AND address_id = ?2`).bind(submissionId, addressId),
    ]);
    return "done";
  }
  // Temporary failure: release the claim so the retry can take it straight away.
  await env.DB.prepare(`UPDATE notification_sends SET claimed_at = 0 WHERE submission_id = ?1 AND address_id = ?2 AND sent_at IS NULL`)
    .bind(submissionId, addressId)
    .run();
  return "retry";
}

/**
 * Claim the right to send one submission to one address.
 * - "claimed": go ahead and send.
 * - "done": already sent (or permanently failed); never send again.
 * - "retry": another attempt holds a fresh claim; try again later.
 * A claim with no sent_at that is released (claimed_at 0) or older than CLAIM_STALE_MS can be taken over, so a
 * crashed attempt does not lose the email.
 */
export async function claimSend(env: Env, submissionId: string, addressId: string, now = Date.now()): Promise<"claimed" | "done" | "retry"> {
  const fresh = await env.DB.prepare(
    `INSERT INTO notification_sends (submission_id, address_id, claimed_at) VALUES (?1, ?2, ?3)
     ON CONFLICT DO NOTHING RETURNING submission_id`,
  )
    .bind(submissionId, addressId, now)
    .first();
  if (fresh) return "claimed";
  const taken = await env.DB.prepare(
    `UPDATE notification_sends SET claimed_at = ?3
      WHERE submission_id = ?1 AND address_id = ?2 AND sent_at IS NULL AND claimed_at < ?4
      RETURNING submission_id`,
  )
    .bind(submissionId, addressId, now, now - CLAIM_STALE_MS)
    .first();
  if (taken) return "claimed";
  const existing = await env.DB.prepare(`SELECT sent_at FROM notification_sends WHERE submission_id = ?1 AND address_id = ?2`)
    .bind(submissionId, addressId)
    .first<{ sent_at: number | null }>();
  return existing && existing.sent_at !== null ? "done" : "retry";
}

/**
 * Reply-To: the first valid of the submission's `replyto`, the form's fixed reply-to, the submitter's email.
 * One plain address only (R-MAIL-3); anything else is skipped.
 */
export function pickReplyTo(...candidates: (string | null | undefined)[]): string | undefined {
  for (const c of candidates) if (c && looksLikeEmail(c)) return c;
  return undefined;
}
