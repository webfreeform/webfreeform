import type { Env } from "./env";
import type { KeyLookup } from "./forms";
import { sendEmail } from "./mailer";
import { dashboardOrigin } from "./notifications/links";
import { hostMatches, hostOf, parseAllowedDomains } from "./origin";
import { DAY_MS, GRACE_PERIOD_DAYS } from "./retention";
import { deletedFormFinalNoticeEmail, deletedFormInUseEmail } from "./email/templates/deletedForm";

/**
 * Keys that stop working must never fail silently (owner incident, 13 to 18 Dec 2026: the site's own contact
 * form was deleted in a cleanup and visitors got "Invalid access key" for five days while nobody was told).
 *
 * - /submit answers a deleted form with its own message and code instead of "Invalid access key".
 * - Each turned-away submission is counted per form (deleted_form_hits).
 * - The owner gets an email: at most MAX_HIT_EMAILS per deletion, at most one a day.
 * - FINAL_NOTICE_DAYS before the purge, one last email if a website used the form in its last week.
 */
export const MAX_HIT_EMAILS = 3;
export const FINAL_NOTICE_DAYS = 3;
/** Final notices sent per cron run at most (the rest follow 5 minutes later). */
const FINAL_NOTICES_PER_RUN = 20;

export interface KeyError {
  status: 400 | 410;
  /** Stable machine-readable reason, next to the human message. */
  code: "invalid_key" | "unknown_key" | "form_deleted" | "form_purged";
  message: string;
}

/** Not a UUID at all. The wording is unchanged from before codes existed; docs and blog posts quote it. */
export const MALFORMED_KEY: KeyError = { status: 400, code: "invalid_key", message: "Invalid access key. Copy it again from your dashboard." };

/**
 * The answer for a key with no live form. Visitors read these too, so each one says the message was not sent.
 * A form whose account is waiting to be deleted answers like a deleted form: anyone can read a page's key, and
 * "the owner is closing their account" is not theirs to know. Signing in again restores it, as the message says.
 */
export function keyError(found: Exclude<KeyLookup, { kind: "live" }>): KeyError {
  switch (found.kind) {
    case "deleted":
    case "account_deleted":
      return {
        status: 410,
        code: "form_deleted",
        message: "This form was deleted, so the message was not sent. If it's your form, you can restore it from your WebfreeForm dashboard.",
      };
    case "purged":
      return {
        status: 410,
        code: "form_purged",
        message: "This form was deleted for good, so the message was not sent. Its owner needs to make a new form and use its access key.",
      };
    default:
      return {
        status: 400,
        code: "unknown_key",
        message: "Invalid access key. No form uses this key, so check it against the key on your form's Setup page.",
      };
  }
}

/**
 * The page that sent a request: origin and path from Referer, else the Origin header. Query and fragment are dropped
 * (they can carry personal data), control characters removed, at most 300 characters.
 */
export function sendingPage(referer: string | null | undefined, origin: string | null | undefined): string | null {
  for (const raw of [referer, origin]) {
    if (!raw) continue;
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      continue;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") continue;
    const page = u.origin + (u.pathname === "/" ? "" : u.pathname);
    return page.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, "").slice(0, 300);
  }
  return null;
}

/**
 * `page` only when its host is one of the form's own sites (its allowed domains or its website), else null.
 * Referer and Origin are whatever the sender says, and the page is quoted in emails we sign: a stranger who has a
 * deleted form's key must not be able to put their own link in front of the owner.
 */
export function ownSitePage(page: string | null, form: { allowed_domains: unknown; website: string | null }): string | null {
  const host = hostOf(page);
  if (!host) return null;
  const site = hostOf(form.website)?.replace(/^www\./, "");
  const own = (parseAllowedDomains(form.allowed_domains) ?? []).some((p) => hostMatches(host, p)) || (!!site && hostMatches(host, site));
  return own ? page : null;
}

type DeletedHit = Extract<KeyLookup, { kind: "deleted" }>;

/**
 * Count one submission turned away by a deleted form and, when allowed, email the owner. Called after the response
 * (waitUntil), so it never slows the visitor down. The row is only written while the form is still deleted, and
 * `from` is only kept when it is one of the form's own sites (ownSitePage).
 */
export async function recordDeletedFormHit(env: Env, hit: DeletedHit, from: string | null, now = Date.now()): Promise<{ emailed: boolean }> {
  const form = await env.DB.prepare(`SELECT allowed_domains, website FROM forms WHERE id = ?1 AND deleted_at IS NOT NULL`)
    .bind(hit.formId)
    .first<{ allowed_domains: string | null; website: string | null }>();
  if (!form) return { emailed: false }; // restored or purged meanwhile
  const page = ownSitePage(from, form);
  await env.DB.prepare(
    `INSERT INTO deleted_form_hits (form_id, owner_id, hits, first_at, last_at, last_from)
     SELECT ?1, ?2, 1, ?3, ?3, ?4 WHERE EXISTS (SELECT 1 FROM forms WHERE id = ?1 AND deleted_at IS NOT NULL)
     ON CONFLICT(form_id) DO UPDATE SET hits = hits + 1, last_at = excluded.last_at,
            last_from = COALESCE(excluded.last_from, deleted_form_hits.last_from)`,
  )
    .bind(hit.formId, hit.ownerId, now, page)
    .run();

  // Claim the right to email: fewer than MAX_HIT_EMAILS so far, and none in the last day. Atomic, so two
  // submissions at once can't both send.
  const claim = await env.DB.prepare(
    `UPDATE deleted_form_hits SET emails_sent = emails_sent + 1, last_email_at = ?2
      WHERE form_id = ?1 AND emails_sent < ?3 AND (last_email_at IS NULL OR last_email_at <= ?4)
      RETURNING hits, last_from, emails_sent`,
  )
    .bind(hit.formId, now, MAX_HIT_EMAILS, now - DAY_MS)
    .first<{ hits: number; last_from: string | null; emails_sent: number }>();
  if (!claim) return { emailed: false };

  const owner = await env.DB.prepare(`SELECT email FROM users WHERE id = ?1 AND deleted_at IS NULL`).bind(hit.ownerId).first<{ email: string | null }>();
  const origin = dashboardOrigin(env);
  if (!owner?.email || !origin) return { emailed: false }; // nothing to send to: keep the claim so we don't retry on every hit

  const mail = deletedFormInUseEmail({
    appName: env.APP_NAME,
    formName: hit.name,
    deletedAt: hit.deletedAt,
    restoreUntil: hit.deletedAt + GRACE_PERIOD_DAYS * DAY_MS,
    hits: claim.hits,
    from: claim.last_from,
    url: `${origin}/forms#recently-deleted`,
    last: claim.emails_sent >= MAX_HIT_EMAILS,
    maxEmails: MAX_HIT_EMAILS,
  });
  const res = await sendEmail(env, { from: { email: env.MAIL_FROM, name: env.APP_NAME }, to: owner.email, ...mail });
  if (!res.ok) {
    console.error("Deleted-form email failed", res.error);
    // A passing failure gives the claim back, so the next turned-away submission tries again. An address that can
    // never receive mail keeps it: retrying would only send more mail to a dead address.
    if (!res.permanent) {
      await env.DB.prepare(`UPDATE deleted_form_hits SET emails_sent = emails_sent - 1, last_email_at = NULL WHERE form_id = ?1 AND emails_sent > 0`)
        .bind(hit.formId)
        .run();
    }
    return { emailed: false };
  }
  return { emailed: true };
}

/**
 * Cron: FINAL_NOTICE_DAYS before the purge, tell the owner once about a deleted form that a website still used in
 * its last 7 days. Bounded and idempotent (final_notice_at is the claim).
 */
export async function sendFinalNotices(env: Env, now = Date.now()): Promise<{ sent: number }> {
  const origin = dashboardOrigin(env);
  if (!origin) return { sent: 0 };
  const grace = GRACE_PERIOD_DAYS * DAY_MS;
  const { results } = await env.DB.prepare(
    `SELECT h.form_id, h.last_at, h.last_from, f.name, f.deleted_at, u.email
       FROM deleted_form_hits h
       JOIN forms f ON f.id = h.form_id
       JOIN users u ON u.id = f.owner_id
      WHERE h.final_notice_at IS NULL AND f.deleted_at IS NOT NULL
        AND f.deleted_at <= ?1 AND f.deleted_at > ?2 AND h.last_at >= ?3 AND u.deleted_at IS NULL
      ORDER BY f.deleted_at LIMIT ?4`,
  )
    .bind(now - grace + FINAL_NOTICE_DAYS * DAY_MS, now - grace, now - 7 * DAY_MS, FINAL_NOTICES_PER_RUN)
    .all<{ form_id: string; last_at: number; last_from: string | null; name: string; deleted_at: number; email: string | null }>();

  let sent = 0;
  for (const r of results) {
    const claimed = await env.DB.prepare(
      `UPDATE deleted_form_hits SET final_notice_at = ?2 WHERE form_id = ?1 AND final_notice_at IS NULL RETURNING form_id`,
    )
      .bind(r.form_id, now)
      .first();
    if (!claimed || !r.email) continue;
    const mail = deletedFormFinalNoticeEmail({
      appName: env.APP_NAME,
      formName: r.name,
      deletedAt: r.deleted_at,
      purgeAt: r.deleted_at + grace,
      lastHitAt: r.last_at,
      from: r.last_from,
      url: `${origin}/forms#recently-deleted`,
    });
    const res = await sendEmail(env, { from: { email: env.MAIL_FROM, name: env.APP_NAME }, to: r.email, ...mail });
    if (res.ok) {
      sent++;
    } else {
      console.error("Final-notice email failed", res.error);
      // Retry a passing failure on the next run; an address that can never receive mail keeps the claim.
      if (!res.permanent) await env.DB.prepare(`UPDATE deleted_form_hits SET final_notice_at = NULL WHERE form_id = ?1`).bind(r.form_id).run();
    }
  }
  return { sent };
}
