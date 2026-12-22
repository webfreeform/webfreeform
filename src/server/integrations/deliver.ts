import { featureLimits } from "../app/features";
import type { DeliveryRecord } from "../app/types";
import type { Env, Job, JobOutcome, PendingSubmission } from "../env";
import { idAt, newId } from "../ids";
import { emailLinkOrigin } from "../unsubscribe";
import { listSubmissionAttachments } from "../uploads";
import { integrationAvailability, isIntegrationAvailable } from "./availability";
import { sendDiscord } from "./discord";
import { notifyIntegrationDisabled } from "./notice";
import { FORM_DELIVERIES_PER_MINUTE, hostRateLimited } from "./outbound";
import { sendSheets } from "./sheets";
import { sendSlack } from "./slack";
import {
  DELIVERY_COLS,
  formOwner,
  getIntegration,
  listIntegrations,
  openConfig,
  parsePublic,
  sealConfig,
  targetHost,
  toDeliveryRecord,
  type DeliveryPayload,
  type DeliveryRow,
  type DiscordConfig,
  type IntegrationRow,
  type SendOutcome,
  type SheetsConfig,
  type SlackConfig,
  type TelegramConfig,
  type WebhookConfig,
} from "./store";
import { sendTelegram } from "./telegram";
import { sendWebhook } from "./webhook";

/**
 * Integration delivery (docs/plan/11-feature-parity.md 1.6, R-OUT-4, T11, T13).
 *
 * One `deliver` job per integration per clean submission, at most 5 targets. Each attempt is logged in
 * `deliveries`. Failures retry from the queue after 1 min, 5 min, 30 min, 2 h and 12 h; after that the delivery
 * is marked failed. 50 consecutive failed attempts switch the integration off and email the owner. A target that
 * is gone (deleted webhook, bot removed, revoked Google access) fails at once and, where the provider says so,
 * switches the integration off.
 */

export const RETRY_DELAYS_S = [60, 300, 1800, 7200, 43_200] as const;
export const AUTO_DISABLE_AFTER = 50;
export const MAX_TARGETS = 5;
export const TOO_MANY_FAILURES = "It failed 50 times in a row.";

/** Delay before the next try after `attempts` tries, or null when the retries are used up. */
export function retryDelay(attempts: number): number | null {
  return attempts >= 1 && attempts <= RETRY_DELAYS_S.length ? RETRY_DELAYS_S[attempts - 1]! : null;
}

/** Pending = not ready to deliver yet (Telegram chat waiting for its code, Sheets waiting for a spreadsheet). */
export const isPending = (row: Pick<IntegrationRow, "config_public">) => parsePublic(row).pending === "true";

/** A queued delivery runs within seconds, and one waiting for a rate limit moves its date every minute. */
const LOST_AFTER_MS = 10 * 60_000;

export async function enqueueIntegrationDeliveries(env: Env, s: PendingSubmission): Promise<void> {
  if (s.isSpam) return;
  const owner = await formOwner(env, s.formId);
  if (!owner) return;
  const limits = featureLimits(owner.plan).integrations;
  if (!limits.enabled) return;
  const available = integrationAvailability(env);
  const rows = await listIntegrations(env, s.formId);
  const usable = (r: IntegrationRow) => available[r.type] && limits.types.includes(r.type) && !isPending(r) && !r.disabled_reason;
  const targets = rows.filter((r) => r.enabled === 1 && usable(r));

  // D2: the `webhook` field only selects one of this form's registered webhooks, by exact URL. It may pick one the
  // owner switched off (a webhook kept for "on request" use), never one that switched itself off.
  const requested = s.webhookRequested?.trim();
  if (requested && limits.webhookField) {
    for (const r of rows) {
      if (r.type !== "webhook" || targets.includes(r) || !usable(r)) continue;
      try {
        if ((await openConfig<WebhookConfig>(env, r)).url === requested) {
          targets.push(r);
          break;
        }
      } catch {
        /* unreadable config: skip */
      }
    }
  }

  const chosen = targets.slice(0, Math.min(MAX_TARGETS, limits.maxPerForm));
  if (chosen.length === 0) return;
  const now = Date.now();
  // A retried ingest: keep the deliveries it already logged. They are done, queued or on their own retries. Only one
  // that is long overdue and was never tried has lost its queue job (a crash below), so it gets a new one.
  const logged = await env.DB.prepare(
    `SELECT id, integration_id, status = 'retrying' AND attempts = 0 AND next_retry_at <= ?2 AS lost
       FROM deliveries WHERE submission_id = ?1 AND integration_id IS NOT NULL`,
  )
    .bind(s.id, now - LOST_AFTER_MS)
    .all<{ id: string; integration_id: string; lost: number }>();
  const before = new Map(logged.results.map((d) => [d.integration_id, d]));
  const jobs: { body: Job }[] = [];
  const inserts = [];
  const added: string[] = [];
  const push = (integrationId: string, deliveryId: string) =>
    jobs.push({ body: { t: "deliver", submissionId: s.id, formId: s.formId, integrationId, deliveryId, origin: s.linkOrigin ?? null } });
  for (const r of chosen) {
    const old = before.get(r.id);
    if (old) {
      if (old.lost === 1) push(r.id, old.id);
      continue;
    }
    const id = newId("dlv", now);
    inserts.push(
      env.DB.prepare(
        `INSERT INTO deliveries (id, form_id, submission_id, integration_id, channel, target, status, attempts, next_retry_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'retrying', 0, ?7, ?7, ?7)`,
      ).bind(id, s.formId, s.id, r.id, r.type, targetHost(r.type, parsePublic(r)), now),
    );
    added.push(id);
    push(r.id, id);
  }
  if (inserts.length) await env.DB.batch(inserts);
  if (jobs.length === 0) return;
  try {
    await env.JOBS.sendBatch(jobs);
  } catch (err) {
    // Not queued, so not logged either: the retried ingest starts these again.
    await env.DB.prepare(`DELETE FROM deliveries WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(added)).run();
    throw err;
  }
}

/** The submission as integrations see it, or null when it is gone, is spam or belongs to another form. */
export async function buildPayload(env: Env, formId: string, submissionId: string, origin: string | null): Promise<DeliveryPayload | null> {
  const row = await env.DB.prepare(
    `SELECT s.id, s.created_at, s.fields, f.name AS form_name FROM submissions s JOIN forms f ON f.id = s.form_id
      WHERE s.id = ?1 AND s.form_id = ?2 AND s.is_spam = 0 AND f.deleted_at IS NULL`,
  )
    .bind(submissionId, formId)
    .first<{ id: string; created_at: number; fields: string; form_name: string }>();
  if (!row) return null;
  let fields: Record<string, string> = {};
  try {
    fields = JSON.parse(row.fields) as Record<string, string>;
  } catch {
    /* keep empty */
  }
  const attachments = await listSubmissionAttachments(env, row.id, emailLinkOrigin(env, origin)).catch(() => []);
  return { formId, formName: row.form_name, submissionId: row.id, submittedAt: row.created_at, fields, attachments };
}

/** Send one payload to one integration. Never throws. */
export async function sendToIntegration(env: Env, row: IntegrationRow, p: DeliveryPayload, deliveryId: string): Promise<SendOutcome> {
  try {
    switch (row.type) {
      case "webhook":
        return await sendWebhook(env, await openConfig<WebhookConfig>(env, row), p, deliveryId);
      case "slack":
        return await sendSlack(await openConfig<SlackConfig>(env, row), p);
      case "discord":
        return await sendDiscord(await openConfig<DiscordConfig>(env, row), p);
      case "telegram": {
        const cfg = await openConfig<TelegramConfig>(env, row);
        const out = await sendTelegram(env, cfg, p);
        if (out.migrateTo && out.migrateTo !== cfg.chatId) {
          await env.DB.prepare(`UPDATE integrations SET config_enc = ?2, updated_at = ?3 WHERE id = ?1`)
            .bind(row.id, await sealConfig(env, { chatId: out.migrateTo }), Date.now())
            .run();
        }
        return out;
      }
      case "google_sheets":
        return await sendSheets(env, row.id, await openConfig<SheetsConfig>(env, row), p);
      default:
        return { ok: false, status: null, error: "Unknown integration type.", durationMs: 0, permanent: true };
    }
  } catch (err) {
    console.error("integration send failed", row.type, err instanceof Error ? err.name : "error");
    return { ok: false, status: null, error: "Delivery failed on our side.", durationMs: 0 };
  }
}

async function getDelivery(env: Env, id: string): Promise<DeliveryRow | null> {
  return env.DB.prepare(`SELECT ${DELIVERY_COLS} FROM deliveries WHERE id = ?1`).bind(id).first<DeliveryRow>();
}

async function finish(env: Env, id: string, status: "sent" | "failed" | "skipped", o: Partial<SendOutcome> & { attempts?: number }, now = Date.now()) {
  await env.DB.prepare(
    `UPDATE deliveries SET status = ?2, attempts = COALESCE(?3, attempts), response_code = ?4, error = ?5, duration_ms = ?6,
            next_retry_at = NULL, updated_at = ?7 WHERE id = ?1`,
  )
    .bind(id, status, o.attempts ?? null, o.status ?? null, o.error ? o.error.slice(0, 256) : null, o.durationMs ?? null, now)
    .run();
}

/** Switch an integration off once (the first caller wins), skip its queued deliveries and email the owner. */
export async function disableIntegration(env: Env, row: IntegrationRow, reason: string, origin: string | null, now = Date.now()) {
  const won = await env.DB.prepare(
    `UPDATE integrations SET enabled = 0, disabled_reason = ?2, updated_at = ?3 WHERE id = ?1 AND disabled_reason IS NULL RETURNING id`,
  )
    .bind(row.id, reason.slice(0, 200), now)
    .first();
  if (!won) return;
  await env.DB.prepare(
    `UPDATE deliveries SET status = 'skipped', error = 'The integration was switched off.', next_retry_at = NULL, updated_at = ?2
      WHERE integration_id = ?1 AND status = 'retrying'`,
  )
    .bind(row.id, now)
    .run();
  const owner = await formOwner(env, row.form_id);
  if (owner) {
    await notifyIntegrationDisabled(env, { email: owner.email, formId: row.form_id, formName: owner.form_name, type: row.type, reason, origin, integrationId: row.id }).catch(() => {});
  }
}

/** Deliveries of this form in the last minute (all integrations), from the log (T11: 60 a minute per form). */
async function formRateLimited(env: Env, formId: string, now: number): Promise<boolean> {
  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM deliveries WHERE form_id = ?1 AND id > ?2 AND integration_id IS NOT NULL AND attempts > 0 AND updated_at > ?3`,
  )
    .bind(formId, idAt("dlv", now - 13 * 3_600_000), now - 60_000)
    .first<{ n: number }>();
  return (r?.n ?? 0) >= FORM_DELIVERIES_PER_MINUTE;
}

/** Handle one `deliver` job. `attempts` is the queue's attempt counter (1 = first try). */
export async function handleDeliverJob(env: Env, job: Extract<Job, { t: "deliver" }>, attempts: number): Promise<JobOutcome> {
  const now = Date.now();
  let deliveryId = job.deliveryId ?? null;
  if (deliveryId) {
    const d = await getDelivery(env, deliveryId);
    if (!d || d.status !== "retrying") return "done"; // finished, skipped or deleted (redelivered message)
  }
  const row = await getIntegration(env, job.integrationId, job.formId);
  if (!row) {
    if (deliveryId) await finish(env, deliveryId, "skipped", { error: "The integration was deleted." });
    return "done";
  }
  if (!deliveryId) {
    deliveryId = newId("dlv", now);
    await env.DB.prepare(
      `INSERT INTO deliveries (id, form_id, submission_id, integration_id, channel, target, status, attempts, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'retrying', 0, ?7, ?7)`,
    )
      .bind(deliveryId, job.formId, job.submissionId, row.id, row.type, targetHost(row.type, parsePublic(row)), now)
      .run();
  }
  const skip = async (error: string) => {
    await finish(env, deliveryId!, "skipped", { error });
    return "done" as const;
  };
  if (row.disabled_reason) return skip("The integration was switched off.");
  if (isPending(row)) return skip("The integration is not set up yet.");
  if (!isIntegrationAvailable(env, row.type)) return skip("Not available on this server yet.");
  const owner = await formOwner(env, job.formId);
  if (!owner) return skip("The form was deleted or blocked.");
  const limits = featureLimits(owner.plan).integrations;
  if (!limits.enabled || !limits.types.includes(row.type)) return skip("Integrations are not part of your plan.");
  const payload = await buildPayload(env, job.formId, job.submissionId, job.origin ?? null);
  if (!payload) return skip("The submission was deleted.");

  const host = targetHost(row.type, parsePublic(row));
  if ((await formRateLimited(env, job.formId, now)) || (await hostRateLimited(env, host, now))) {
    if (attempts > RETRY_DELAYS_S.length) {
      await finish(env, deliveryId, "failed", { attempts: attempts - 1, error: "Too many deliveries at once. Gave up after waiting." });
      return "done";
    }
    await env.DB.prepare(`UPDATE deliveries SET next_retry_at = ?2, updated_at = ?3 WHERE id = ?1`).bind(deliveryId, now + 60_000, now).run();
    return { retryAfterSeconds: 60 };
  }

  const out = await sendToIntegration(env, row, payload, deliveryId);
  return recordOutcome(env, row, deliveryId, attempts, out, job.origin ?? null);
}

/** Store one attempt's outcome and decide what the queue does next. */
export async function recordOutcome(
  env: Env,
  row: IntegrationRow,
  deliveryId: string,
  attempts: number,
  out: SendOutcome,
  origin: string | null,
  now = Date.now(),
): Promise<JobOutcome> {
  if (out.ok) {
    await finish(env, deliveryId, "sent", { ...out, attempts }, now);
    await env.DB.prepare(`UPDATE integrations SET failure_count = 0 WHERE id = ?1 AND failure_count > 0`).bind(row.id).run();
    return "done";
  }
  const counted = await env.DB.prepare(
    `UPDATE integrations SET failure_count = failure_count + 1, last_failure_at = ?2 WHERE id = ?1 RETURNING failure_count`,
  )
    .bind(row.id, now)
    .first<{ failure_count: number }>();
  const failures = counted?.failure_count ?? 0;
  const disableReason = out.disable ?? (failures >= AUTO_DISABLE_AFTER ? TOO_MANY_FAILURES : null);
  const delay = out.permanent || disableReason ? null : retryDelay(attempts);
  if (delay === null) {
    await finish(env, deliveryId, "failed", { ...out, attempts }, now);
  } else {
    const wait = Math.min(43_200, Math.max(delay, out.retryAfter ?? 0));
    await env.DB.prepare(
      `UPDATE deliveries SET status = 'retrying', attempts = ?2, response_code = ?3, error = ?4, duration_ms = ?5, next_retry_at = ?6, updated_at = ?7
        WHERE id = ?1`,
    )
      .bind(deliveryId, attempts, out.status, out.error ? out.error.slice(0, 256) : null, out.durationMs, now + wait * 1000, now)
      .run();
  }
  if (disableReason) await disableIntegration(env, row, disableReason, origin, now);
  return delay === null ? "done" : { retryAfterSeconds: Math.min(43_200, Math.max(delay, out.retryAfter ?? 0)) };
}

/** Sample submission for the Send test button. */
export function testPayload(formId: string, formName: string, now = Date.now()): DeliveryPayload {
  return {
    formId,
    formName,
    submissionId: "sub_test",
    submittedAt: now,
    fields: { name: "Test sender", email: "test@example.com", message: "This is a test from WebfreeForm. You can ignore it." },
    attachments: [],
    test: true,
  };
}

/**
 * Send test (dashboard button): one synchronous attempt with sample data, logged like any delivery
 * (submission_id NULL). It does not count toward the failure counter.
 */
export async function sendTestDelivery(env: Env, row: IntegrationRow, formName: string, now = Date.now()): Promise<DeliveryRecord> {
  const id = newId("dlv", now);
  const host = targetHost(row.type, parsePublic(row));
  await env.DB.prepare(
    `INSERT INTO deliveries (id, form_id, submission_id, integration_id, channel, target, status, attempts, created_at, updated_at)
     VALUES (?1, ?2, NULL, ?3, ?4, ?5, 'retrying', 0, ?6, ?6)`,
  )
    .bind(id, row.form_id, row.id, row.type, host, now)
    .run();
  const out = await sendToIntegration(env, row, testPayload(row.form_id, formName, now), id);
  await finish(env, id, out.ok ? "sent" : "failed", { ...out, attempts: 1 });
  const rec = await getDelivery(env, id);
  return toDeliveryRecord(rec!);
}
