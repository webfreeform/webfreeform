import { renderDigest, type DigestItem } from "../email/templates/digest";
import type { Env, Job, JobOutcome } from "../env";
import { FORM_SENDS_SQL } from "../forms";
import { idAt } from "../ids";
import { sendEmail } from "../mailer";
import { emailLinkOrigin, listUnsubscribeHeaders, unsubscribeUrl } from "../unsubscribe";
import { dashboardOrigin, formDashboardUrl, submissionDashboardUrl } from "./links";
import { routeSubmission, routingRecipients } from "./rules";

/**
 * Daily digest (W1-D). A recipient with frequency "daily" gets one email per UTC day at the form's digest hour
 * (forms.digest_hour, default 08:00 UTC) listing the clean submissions routed to them since their last digest.
 *
 * - scheduleDigests() runs from the 5-minute cron. For each daily recipient whose hour has come today and who has
 *   no digest_runs row for today, it inserts the row (ON CONFLICT DO NOTHING: one per day) and enqueues a job.
 *   A row whose job was lost (enqueue failed, retries used up) is re-enqueued after REENQUEUE_AFTER_MS.
 * - handleDigestJob() claims the row (claimed_at), sends, then sets sent_at. A redelivered or duplicate job finds
 *   the claim or sent_at and does nothing, so a digest is never sent twice. A temporary send failure releases the
 *   claim and retries.
 * - Window: [window_start, window_end). window_end is today at the digest hour; window_start is the previous run's
 *   window_end (up to 3 days back), else 24 hours earlier. Changing the hour never lists a submission twice.
 * - Submissions this recipient already got by instant email (notification_sends) are left out, so switching from
 *   instant to daily mid-day never repeats one. No email when nothing matched.
 */

export const DIGEST_LIST_MAX = 200;
/** Most submissions read per digest. Past it the email says "at least N more". */
export const DIGEST_SCAN_MAX = 2000;
/** Most digests scheduled per cron run; the rest follow on the next runs of the same day. */
export const DIGESTS_PER_RUN = 200;
const DAY_MS = 86_400_000;
/** How far back a previous run may set the window start (longer gaps start 24 hours back). */
const MAX_CARRY_MS = 3 * DAY_MS;
/** A claim older than this with no sent_at is treated as a crashed attempt. */
const CLAIM_STALE_MS = 10 * 60_000;
/** An unfinished run not touched for this long gets its job enqueued again (by the cron). */
export const REENQUEUE_AFTER_MS = 30 * 60_000;
const MAX_ENQUEUES = 6;

/** "YYYY-MM-DD" of a UTC time. */
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** When today's digest at `hour` UTC is due (window end). */
export function digestWindowEnd(now: number, hour: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour);
}

/** Window start: the previous run's end when recent enough, else 24 hours before `end`. */
export function digestWindowStart(end: number, previousEnd: number | null): number {
  if (previousEnd !== null && previousEnd < end && previousEnd >= end - MAX_CARRY_MS) return previousEnd;
  return end - DAY_MS;
}

/** Schedule today's due digests and re-enqueue lost ones. Bounded and idempotent; safe to run every 5 minutes. */
export async function scheduleDigests(env: Env, now = Date.now()): Promise<{ scheduled: number; requeued: number }> {
  const day = utcDay(now);
  const hour = new Date(now).getUTCHours();
  const { results } = await env.DB.prepare(
    `SELECT fr.form_id, fr.address_id, f.digest_hour
       FROM form_recipients fr
       JOIN forms f ON f.id = fr.form_id
       JOIN users u ON u.id = f.owner_id
      WHERE fr.frequency = 'daily'
        AND ${FORM_SENDS_SQL}
        AND f.digest_hour <= ?1
        AND NOT EXISTS (SELECT 1 FROM digest_runs r WHERE r.form_id = fr.form_id AND r.address_id = fr.address_id AND r.day = ?2)
      LIMIT ?3`,
  )
    .bind(hour, day, DIGESTS_PER_RUN)
    .all<{ form_id: string; address_id: string; digest_hour: number }>();

  const jobs: Job[] = [];
  for (const r of results) {
    const end = digestWindowEnd(now, r.digest_hour);
    const prev = await env.DB.prepare(`SELECT MAX(window_end) AS e FROM digest_runs WHERE form_id = ?1 AND address_id = ?2 AND window_end < ?3`)
      .bind(r.form_id, r.address_id, end)
      .first<{ e: number | null }>();
    const start = digestWindowStart(end, prev?.e ?? null);
    const inserted = await env.DB.prepare(
      `INSERT INTO digest_runs (form_id, address_id, day, window_start, window_end, enqueued_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6) ON CONFLICT DO NOTHING RETURNING day`,
    )
      .bind(r.form_id, r.address_id, day, start, end, now)
      .first();
    if (inserted) jobs.push({ t: "digest", formId: r.form_id, addressId: r.address_id, day });
  }

  // Lost jobs: unfinished, unclaimed (or stale claim), not enqueued for a while, from today or yesterday.
  const { results: lost } = await env.DB.prepare(
    `UPDATE digest_runs SET enqueued_at = ?1, attempts = attempts + 1
      WHERE sent_at IS NULL AND enqueued_at < ?2 AND attempts < ?3 AND day >= ?4
        AND (claimed_at IS NULL OR claimed_at < ?5)
      RETURNING form_id, address_id, day`,
  )
    .bind(now, now - REENQUEUE_AFTER_MS, MAX_ENQUEUES, utcDay(now - DAY_MS), now - CLAIM_STALE_MS)
    .all<{ form_id: string; address_id: string; day: string }>();
  for (const r of lost) jobs.push({ t: "digest", formId: r.form_id, addressId: r.address_id, day: r.day });

  // Queue sendBatch takes at most 100 messages. A failure here leaves the rows for the sweeper above.
  for (let i = 0; i < jobs.length; i += 100) {
    try {
      await env.JOBS.sendBatch(jobs.slice(i, i + 100).map((body) => ({ body })));
    } catch (err) {
      console.error("Enqueueing digests failed", err instanceof Error ? err.message : String(err));
      break;
    }
  }
  return { scheduled: jobs.length - lost.length, requeued: lost.length };
}

type DigestJob = Extract<Job, { t: "digest" }>;

async function finish(env: Env, job: DigestJob, outcome: "sent" | "empty" | "skipped" | "failed", listed: number | null) {
  await env.DB.prepare(
    `UPDATE digest_runs SET sent_at = ?4, outcome = ?5, listed = ?6 WHERE form_id = ?1 AND address_id = ?2 AND day = ?3`,
  )
    .bind(job.formId, job.addressId, job.day, Date.now(), outcome, listed)
    .run();
}

/** Send one digest. "done" when finished (or nothing to do); a retry delay after a temporary failure. */
export async function handleDigestJob(env: Env, job: DigestJob, now = Date.now()): Promise<JobOutcome> {
  const claim = await env.DB.prepare(
    `UPDATE digest_runs SET claimed_at = ?4
      WHERE form_id = ?1 AND address_id = ?2 AND day = ?3 AND sent_at IS NULL AND (claimed_at IS NULL OR claimed_at < ?5)
      RETURNING window_start, window_end`,
  )
    .bind(job.formId, job.addressId, job.day, now, now - CLAIM_STALE_MS)
    .first<{ window_start: number; window_end: number }>();
  if (!claim) {
    const row = await env.DB.prepare(`SELECT sent_at FROM digest_runs WHERE form_id = ?1 AND address_id = ?2 AND day = ?3`)
      .bind(job.formId, job.addressId, job.day)
      .first<{ sent_at: number | null }>();
    // Unknown run, or already finished: nothing to do. Otherwise another attempt holds a fresh claim.
    return !row || row.sent_at !== null ? "done" : { retryAfterSeconds: 120 };
  }

  try {
    const form = await env.DB.prepare(
      `SELECT f.name, f.owner_id FROM forms f JOIN users u ON u.id = f.owner_id
        WHERE f.id = ?1 AND ${FORM_SENDS_SQL}`,
    )
      .bind(job.formId)
      .first<{ name: string; owner_id: string }>();
    const routing = form ? await routingRecipients(env, job.formId) : [];
    const recipient = routing.find((r) => r.addressId === job.addressId);
    if (!form || !recipient) {
      await finish(env, job, "skipped", null); // form gone, or address no longer deliverable: never send
      return "done";
    }

    const { results } = await env.DB.prepare(
      `SELECT s.id, s.created_at, s.fields FROM submissions s
        WHERE s.form_id = ?1 AND s.is_spam = 0 AND s.id >= ?2 AND s.id < ?3
          AND NOT EXISTS (SELECT 1 FROM notification_sends ns WHERE ns.submission_id = s.id AND ns.address_id = ?4)
        ORDER BY s.id LIMIT ?5`, // ids are time-ordered, so the window is one index range
    )
      .bind(job.formId, idAt("sub", claim.window_start), idAt("sub", claim.window_end), job.addressId, DIGEST_SCAN_MAX)
      .all<{ id: string; created_at: number; fields: string }>();
    const matched: { id: string; created_at: number; fields: Record<string, string> }[] = [];
    for (const s of results) {
      let fields: Record<string, string> = {};
      try {
        fields = JSON.parse(s.fields) as Record<string, string>;
      } catch {
        /* unreadable row: route on no fields */
      }
      if (routeSubmission(routing, fields).targets.some((r) => r.addressId === job.addressId)) matched.push({ id: s.id, created_at: s.created_at, fields });
    }
    if (matched.length === 0) {
      await finish(env, job, "empty", 0);
      return "done";
    }

    const dash = dashboardOrigin(env);
    const items: DigestItem[] = matched.slice(0, DIGEST_LIST_MAX).map((s) => ({
      id: s.id,
      submittedAt: s.created_at,
      fields: s.fields,
      url: dash ? submissionDashboardUrl(dash, job.formId, s.id) : null,
    }));
    const origin = emailLinkOrigin(env, null);
    const unsub = origin ? await unsubscribeUrl(env, origin, job.addressId) : null;
    const mail = renderDigest({
      appName: env.APP_NAME,
      formName: form.name,
      day: job.day,
      items,
      more: matched.length - items.length,
      moreAtLeast: results.length >= DIGEST_SCAN_MAX,
      inboxUrl: dash ? formDashboardUrl(dash, job.formId) : null,
      unsubscribeUrl: unsub,
    });
    const res = await sendEmail(env, {
      from: { email: env.MAIL_FROM, name: env.APP_NAME },
      to: recipient.email,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      headers: { "X-Entity-Ref-ID": `digest.${job.formId}.${job.day}`, ...(unsub ? listUnsubscribeHeaders(unsub) : {}) },
    });
    if (res.ok) {
      // Record first: nothing after this may make the job retry, or the digest goes out twice.
      try {
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE digest_runs SET sent_at = ?4, outcome = 'sent', listed = ?5 WHERE form_id = ?1 AND address_id = ?2 AND day = ?3`,
          ).bind(job.formId, job.addressId, job.day, Date.now(), matched.length),
          env.DB.prepare(`UPDATE usage SET emails_sent = emails_sent + 1, updated_at = ?3 WHERE owner_id = ?1 AND month = ?2`).bind(
            form.owner_id,
            new Date(now).toISOString().slice(0, 7),
            Date.now(),
          ),
        ]);
      } catch (err) {
        console.error("Recording a sent digest failed", err instanceof Error ? err.message : String(err));
      }
      return "done";
    }
    if (res.permanent) {
      await env.DB.prepare(`UPDATE recipient_addresses SET bounced_at = ?2 WHERE id = ?1`).bind(job.addressId, Date.now()).run();
      await finish(env, job, "failed", matched.length);
      return "done";
    }
    console.error("Digest send failed", res.error);
  } catch (err) {
    console.error("Digest job failed", err instanceof Error ? err.message : String(err));
  }
  // Temporary failure: release the claim so the retry can take it at once.
  await env.DB.prepare(`UPDATE digest_runs SET claimed_at = NULL WHERE form_id = ?1 AND address_id = ?2 AND day = ?3 AND sent_at IS NULL`)
    .bind(job.formId, job.addressId, job.day)
    .run();
  return { retryAfterSeconds: 300 };
}
