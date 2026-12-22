import { enqueueAutoresponder, handleAutorespondJob } from "./autoresponder";
import type { Env, Job, JobOutcome, PendingSubmission } from "./env";
import { enqueueIntegrationDeliveries, handleDeliverJob } from "./integrations/deliver";
import { attachUploads, listSubmissionAttachments } from "./uploads";
import { DELIVERABLE_SQL, FORM_SENDS_SQL, deliverableRecipients } from "./forms";
import { recordSiteMessage } from "./formSites";
import { looksLikeEmail } from "./parse";
import { defaultSenderName, sendEmail, senderDisplayName, type SendResult } from "./mailer";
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
/**
 * Waits before each retry of a job that failed. About 14 hours in all, so an outage of D1, Queues or the mail
 * service does not lose a message. One entry per retry the queue allows (maxRetries in cloudflare.config.ts).
 */
export const JOB_RETRY_DELAYS_S = [20, 120, 900, 7200, 43_200] as const;
const jobRetryDelay = (attempts: number) => JOB_RETRY_DELAYS_S[Math.min(Math.max(attempts, 1), JOB_RETRY_DELAYS_S.length) - 1]!;

export async function handleQueue(batch: MessageBatch<Job>, env: Env) {
  for (const msg of batch.messages) {
    try {
      const job = msg.body;
      if (job.t === "ingest") await ingest(env, job.submission, msg.attempts);
      else if (job.t === "notify") {
        const outcome = await notify(env, job);
        if (outcome === "retry") {
          msg.retry({ delaySeconds: jobRetryDelay(msg.attempts) });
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
      msg.retry({ delaySeconds: jobRetryDelay(msg.attempts) });
    }
  }
}

/**
 * Store the submission and count it (one transaction), then hand out the work that follows: files, notification
 * emails, integrations, the autoresponse, usage alerts.
 *
 * Queues deliver at least once and this job is retried when a step fails, so every step is safe to run again: the
 * row and its counters go in together or not at all, and each follow-up finds what an earlier run already did
 * (notification_sends, deliveries, autoresponder_sends, owner_email_log). No step may assume it runs only once.
 */
async function ingest(env: Env, s: PendingSubmission, attempts: number) {
  let isSpam = await storedVerdict(env, s.id);
  const before = attempts > 1 ? await env.CACHE.get(ingestedKey(s.id)) : null;
  if (before !== null) {
    if (isSpam === null) return; // stored by an earlier attempt and deleted since: it must not come back
    isSpam ||= before === "1"; // moved out of Spam meanwhile: the owner has read it, so nothing is sent for it now
  }
  if (isSpam === null) {
    const verdict = await classify(env, s);
    if (verdict === "drop") return;
    const fresh = await store(env, s, verdict);
    // Two deliveries of one message at the same moment: the row the other one stored decides.
    isSpam = fresh ? verdict.isSpam : ((await storedVerdict(env, s.id)) ?? verdict.isSpam);
    // Which websites use the form: a plain count, so only for the run that stored the row. Never worth a retry.
    if (fresh && !isSpam) {
      await recordSiteMessage(env, s).catch((err) => console.error("Recording the website failed", err instanceof Error ? err.message : String(err)));
    }
  }

  const failed: string[] = [];
  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      console.error(`ingest step ${name} failed`, err instanceof Error ? err.message : String(err)); // never the submission's data
      failed.push(name);
    }
  };
  // Files belong to the submission whatever its folder (spam files are deleted with the spam).
  await step("uploads", () => attachUploads(env, s));
  if (!isSpam) {
    // Spam is stored for review: never emailed, never sent on, not counted toward the quota.
    await step("notifications", () => enqueueNotifications(env, s));
    await step("integrations", () => enqueueIntegrationDeliveries(env, s));
    // A captcha accepted unchecked during a provider outage is not proof of a human: no autoresponse (security review).
    if (!s.captchaUnverified) await step("autoresponder", () => enqueueAutoresponder(env, s));
    await step("quota", () => checkUsage(env, s));
  }
  // One failed step does not hold up the others; the retry runs them all again.
  if (failed.length) {
    await env.CACHE.put(ingestedKey(s.id), isSpam ? "1" : "0", { expirationTtl: 86_400 }).catch((err) => console.error("ingest marker failed", String(err)));
    throw new Error(`ingest steps failed: ${failed.join(", ")}`);
  }
}

/** Set only when a stored submission's job is retried: its folder at that time ("1" = spam). Outlives the last retry. */
const ingestedKey = (id: string) => `ingested:${id}`;

/** Whether this submission is already stored, and as what: true = spam, false = clean, null = not stored. */
async function storedVerdict(env: Env, id: string): Promise<boolean | null> {
  const row = await env.DB.prepare(`SELECT is_spam FROM submissions WHERE id = ?1`).bind(id).first<{ is_spam: number }>();
  return row ? row.is_spam === 1 : null;
}

interface Verdict {
  isSpam: boolean;
  spamReason: string | null;
}

/** Everything that decides Inbox or Spam after /submit's own filter, or "drop" when the owner's spam ceiling is reached. */
async function classify(env: Env, s: PendingSubmission): Promise<Verdict | "drop"> {
  let reason: string | null = null;
  if (!s.isSpam) {
    // The owner's own spam rules (src/server/spamRules.ts): block lists and the duplicate filter. Fails open.
    const rules = await loadSpamContext(env, s.formId);
    if (rules) reason = await checkFormRules(env, rules, s);
    if (!reason && s.ipHash) {
      const recent = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM submissions WHERE form_id = ?1 AND ip_hash = ?2 AND created_at > ?3 AND is_spam = 0`,
      )
        .bind(s.formId, s.ipHash, s.createdAt - DAY_MS)
        .first<{ n: number }>();
      if ((recent?.n ?? 0) >= IP_DAILY_CAP_PER_FORM) reason = "rate:ip_daily";
    }
    // AI check (on by default), last: only for submissions that passed every other check. Fails open.
    if (!reason && rules) reason = await checkFormAi(env, rules, s);
    if (!reason) return { isSpam: false, spamReason: null };
  }
  const spam = await env.DB.prepare(`SELECT spam_submissions AS n FROM usage WHERE owner_id = ?1 AND month = ?2`)
    .bind(s.ownerId, month(s.createdAt))
    .first<{ n: number }>();
  if ((spam?.n ?? 0) >= SPAM_MONTHLY_CAP) return "drop"; // spam ceiling reached: store nothing
  return { isSpam: true, spamReason: s.isSpam ? s.spamReason : reason };
}

/**
 * Insert the row and add it to the form's and the owner's counters. One D1 batch is one transaction, so a submission
 * is never stored uncounted or counted twice: the counters come first and only move while the row is not there yet.
 * Returns false when it was already stored.
 */
async function store(env: Env, s: PendingSubmission, v: Verdict): Promise<boolean> {
  const clean = v.isSpam ? 0 : 1;
  const spam = v.isSpam ? 1 : 0;
  const notStored = (id: string) => `NOT EXISTS (SELECT 1 FROM submissions WHERE id = ${id})`;
  const out = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `UPDATE forms SET submission_count = submission_count + ?2, spam_count = spam_count + ?3, last_submission_at = ?4
        WHERE id = ?1 AND ${notStored("?5")}`,
    ).bind(s.formId, clean, spam, s.createdAt, s.id),
    env.DB.prepare(
      `INSERT INTO usage (owner_id, month, submissions, spam_submissions, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?5 WHERE ${notStored("?6")}
       ON CONFLICT(owner_id, month) DO UPDATE SET submissions = submissions + excluded.submissions,
              spam_submissions = spam_submissions + excluded.spam_submissions, updated_at = excluded.updated_at`,
    ).bind(s.ownerId, month(s.createdAt), clean, spam, Date.now(), s.id),
    // expires_at comes from the form's retention, else the plan default (spam: the plan's spam retention).
    env.DB.prepare(
      `INSERT INTO submissions (id, form_id, owner_id, created_at, source, is_spam, spam_reason, email, sender_name,
                                subject, site_url, ip_hash, user_agent, country, fields, from_name, reply_to, ip_address, expires_at, source_meta)
       VALUES (?1, ?2, ?3, ?4, ?18, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ${expiresAtForForm("?2", "?4", "?5")}, ?19)
       ON CONFLICT(id) DO NOTHING RETURNING id`,
    ).bind(
      s.id, s.formId, s.ownerId, s.createdAt, spam, v.spamReason, s.email, s.senderName,
      s.subject, s.siteUrl, s.ipHash, s.userAgent, s.country, JSON.stringify(s.fields),
      s.fromName ?? null, s.replyTo ?? null, s.ipAddress ?? null, s.source === "api" ? "api" : "form",
      s.sourceMeta ? JSON.stringify(s.sourceMeta) : null,
    ),
  ]);
  return (out[2]?.results.length ?? 0) > 0;
}

/** One notify job per recipient. */
async function enqueueNotifications(env: Env, s: PendingSubmission): Promise<void> {
  // W1-D routing: conditions pick who gets this submission; daily-digest recipients get it in their digest, never instantly.
  const recipients = await routingRecipients(env, s.formId);
  // `ccemail`: only this owner's own verified, deliverable linked emails; anything else is dropped silently (D1).
  const ccField = await resolveCcField(env, s, new Set(recipients.map((r) => r.addressId)));
  const targets = [...instantTargets(recipients, s.fields).map((r) => r.addressId), ...ccField];
  if (targets.length === 0) return;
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

/** Over-quota flag and the 80%/100% owner emails (each sent at most once a month, see quota.ts). */
async function checkUsage(env: Env, s: PendingSubmission): Promise<void> {
  const m = month(s.createdAt);
  const o = await env.DB.prepare(
    `SELECT u.email, COALESCE(p.name, 'Free') AS plan_name, ${LIMIT_SQL} AS lim, COALESCE(us.submissions, 0) AS used
       FROM users u LEFT JOIN plans p ON p.id = COALESCE(u.plan, 'free')
       LEFT JOIN usage us ON us.owner_id = u.id AND us.month = ?2
      WHERE u.id = ?1`,
  )
    .bind(s.ownerId, m)
    .first<{ email: string | null; plan_name: string; lim: number | null; used: number }>();
  if (!o) return;
  const dashboard = env.APP_ORIGIN ? new URL(env.APP_ORIGIN).origin : env.APP_HOST ? `https://${env.APP_HOST}` : (s.linkOrigin ?? null);
  await onUsageCounted(env, { id: s.ownerId, email: o.email, planName: o.plan_name }, o.used, o.lim, m, dashboard);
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
        AND ${DELIVERABLE_SQL}
      ORDER BY a.id`,
  )
    .bind(s.formId, s.ownerId, JSON.stringify(wanted))
    .all<{ id: string }>();
  return results.map((r) => r.id).filter((id) => !already.has(id));
}

/** A `ccemail` address at send time: still the form owner's deliverable linked email, and the form still allows the field. */
async function ccFieldRecipient(env: Env, formId: string, addressId: string) {
  const row = await env.DB.prepare(
    `SELECT a.id, a.email FROM recipient_addresses a JOIN forms f ON f.owner_id = a.owner_id
      WHERE f.id = ?1 AND a.id = ?2 AND f.allow_cc_field = 1
        AND ${DELIVERABLE_SQL}`,
  )
    .bind(formId, addressId)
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

/** What a notification needs from the submission, its form and the owner. */
interface NotifyRow {
  fields: string; subject: string | null; created_at: number; email: string | null; sender_name: string | null;
  sub_from_name: string | null; reply_to: string | null; ip_address: string | null; form_name: string; from_name: string | null;
  form_reply_to: string | null; intro_text: string | null; email_template: string | null; email_grouping: number;
  show_visitor_ip: number; custom_template: string | null; plan: string | null;
  site_url: string | null; email_show_empty: number; email_context: number;
}

/** Send one notification to one recipient, re-checking consent and the form first: the job may run hours later. */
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
       FROM submissions s JOIN forms f ON f.id = s.form_id JOIN users u ON u.id = f.owner_id
      WHERE s.id = ?1 AND s.form_id = ?2 AND ${FORM_SENDS_SQL}`,
  )
    .bind(submissionId, formId)
    .first<NotifyRow>();
  if (!row) return "done"; // the submission was deleted, or its form may not send any more

  // One email per recipient: claim (submission, address) before sending. A redelivered job finds the claim.
  const claim = await claimSend(env, submissionId, addressId);
  if (claim !== "claimed") return claim;

  // From here on the claim must end as sent, as permanently failed, or released: an error counts as a failed send.
  const result = await sendNotification(env, job, row, recipient, routing, ccField).catch((err): SendResult => {
    console.error("Notification failed", err instanceof Error ? err.message : String(err));
    return { ok: false, permanent: false, error: "error" };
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

/** Build one notification and hand it to the mail service. */
async function sendNotification(
  env: Env,
  job: Extract<Job, { t: "notify" }>,
  row: NotifyRow,
  recipient: { addressId: string; email: string },
  routing: readonly RoutingRecipient[],
  ccField: string[],
): Promise<SendResult> {
  const { submissionId, formId, addressId } = job;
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

  return sendEmail(env, {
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
