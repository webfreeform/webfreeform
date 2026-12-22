import { toProvider, type FormCaptcha } from "./captcha";
import type { Env } from "./env";
import type { SpamLevel } from "./app/features";
import { parseAllowedDomains } from "./origin";
import { sha256Hex } from "./ids";
import { DAY_MS, GRACE_PERIOD_DAYS } from "./retention";

/** SQL (alias `u`): the owner's account is in use, so not blocked by an admin and not being deleted. */
export const OWNER_ACTIVE_SQL = `(u.deleted_at IS NULL AND COALESCE(u.status, 'active') = 'active')`;

/**
 * SQL (aliases `f` and `u`): the form may still send what it already accepted. Every queue job checks this when it
 * runs, because it may run hours after the submission. A paused form passes: pausing only refuses new submissions.
 */
export const FORM_SENDS_SQL = `(f.deleted_at IS NULL AND f.status <> 'blocked' AND ${OWNER_ACTIVE_SQL})`;

/**
 * SQL (alias `a`, recipient_addresses): this linked address may get mail. An autoresponder block only stops
 * autoresponses: someone who confirmed an address for their own forms still gets those forms' emails.
 */
export const DELIVERABLE_SQL = `(a.verified_at IS NOT NULL AND a.unsubscribed_at IS NULL AND a.bounced_at IS NULL AND a.complained_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM suppressions x WHERE x.email = a.email AND x.detail IS NOT 'autoresponder_block'
                          AND (x.expires_at IS NULL OR x.expires_at > unixepoch() * 1000)))`;

/** SQL (alias `a`): the address's state as the dashboard shows it (LinkedEmail.status). */
export const ADDRESS_STATUS_SQL = `(CASE WHEN a.bounced_at IS NOT NULL OR a.complained_at IS NOT NULL THEN 'bounced'
        WHEN a.unsubscribed_at IS NOT NULL THEN 'unsubscribed' WHEN a.verified_at IS NOT NULL THEN 'verified' ELSE 'pending' END)`;

/** What /submit needs to know about a form. Cached in KV under key:<access_key>. */
export interface CachedForm {
  /** Bump when the shape changes: older entries are ignored and reloaded from D1. */
  v: 3;
  formId: string;
  ownerId: string;
  name: string;
  status: "active" | "paused" | "blocked";
  redirectUrl: string | null;
  defaultSubject: string | null;
  honeypot: boolean;
  spamFilter: boolean;
  /** Host patterns from forms.allowed_domains. null = any origin. */
  allowedDomains: string[] | null;
  /** Accept posts with no Origin/Referer even when allowedDomains is set. */
  allowServerSide: boolean;
  captcha: FormCaptcha;
  spamLevel: SpamLevel;
  /** Capture the raw IP into the submission (forms.show_visitor_ip). */
  showVisitorIp: boolean;
  /** Pass `ccemail` / `webhook` through to the consumer (it re-validates both). */
  allowCcField: boolean;
  allowWebhookField: boolean;
  /** Accept file fields (forms.uploads_enabled; plan and R2 availability are checked by the uploads module). */
  uploadsEnabled: boolean;
}

const CACHE_TTL_SECONDS = 60;
const NEGATIVE_TTL_SECONDS = 60;

/** Access keys are UUIDs (crypto.randomUUID, so lower case). Anything else is rejected before any KV or D1 lookup (R-IN-6). */
export const ACCESS_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A pasted key in the form keys are stored in: trimmed and lower case. D1 compares text exactly, so a key pasted
 * in capitals used to pass the format check and then match no form. null = not a UUID at all.
 */
export function normalizeAccessKey(raw: string | null | undefined): string | null {
  const key = (raw ?? "").trim().toLowerCase();
  return ACCESS_KEY_RE.test(key) ? key : null;
}

/**
 * What an access key points at.
 * - live: a form that exists (it may still be paused or blocked; callers check status).
 * - deleted: the owner deleted the form less than GRACE_PERIOD_DAYS ago; it can be restored with the same key.
 * - account_deleted: the owner asked to delete their whole account.
 * - purged: the form was deleted for good (after the grace period).
 * - unknown: no form ever had this key, as far as we can tell.
 */
export type KeyLookup =
  | { kind: "live"; form: CachedForm }
  | { kind: "deleted"; formId: string; ownerId: string; name: string; deletedAt: number }
  | { kind: "account_deleted" }
  | { kind: "purged" }
  | { kind: "unknown" };

/**
 * KV value for a key with no live form. It has no `v` field on purpose: a Worker version from before this entry
 * existed reads it as a cache miss and falls back to D1, never as a form. Unknown keys are `{ g: "unknown" }` and
 * not the older "0": during a rolling deploy an old version writes "0" for a deleted form too (its query skips
 * deleted forms), so "0" is read as a miss here rather than trusted.
 */
type GoneEntry =
  | { g: "deleted"; formId: string; ownerId: string; name: string; deletedAt: number }
  | { g: "account_deleted" }
  | { g: "purged" }
  | { g: "unknown" };

const graceCutoff = (now: number) => now - GRACE_PERIOD_DAYS * DAY_MS;

function fromGone(e: GoneEntry, now: number): KeyLookup {
  if (e.g === "deleted") {
    // Past the grace period the purge job may run at any moment: no more "restore it" advice.
    if (e.deletedAt <= graceCutoff(now)) return { kind: "purged" };
    return { kind: "deleted", formId: e.formId, ownerId: e.ownerId, name: e.name, deletedAt: e.deletedAt };
  }
  return { kind: e.g };
}

export async function loadForm(env: Env, accessKey: string): Promise<CachedForm | null> {
  const found = await lookupKey(env, accessKey);
  return found.kind === "live" ? found.form : null;
}

/** Resolve an access key (already normalized) through the KV snapshot, then D1. Every answer is cached for 60 s. */
export async function lookupKey(env: Env, accessKey: string, now = Date.now()): Promise<KeyLookup> {
  const cacheKey = `key:${accessKey}`;
  const cached = await env.CACHE.get<CachedForm | GoneEntry | 0>(cacheKey, "json");
  if (cached && typeof cached === "object") {
    if ("v" in cached && cached.v === 3) return { kind: "live", form: cached };
    if ("g" in cached) return fromGone(cached, now);
  }

  const row = await env.DB.prepare(
    `SELECT f.id, f.owner_id, f.name, f.status, f.redirect_url, f.default_subject,
            f.honeypot_enabled, f.spam_filter_enabled, f.allowed_domains, f.allow_server_side,
            f.captcha_provider, f.captcha_secret_enc, f.recaptcha_min_score, f.spam_level, f.show_visitor_ip,
            f.allow_cc_field, f.allow_webhook_field, f.uploads_enabled, f.deleted_at, u.deleted_at AS owner_deleted_at,
            ${OWNER_ACTIVE_SQL} AS owner_active
       FROM forms f JOIN users u ON u.id = f.owner_id
      WHERE f.access_key = ?1`,
  )
    .bind(accessKey)
    .first<Record<string, unknown>>();

  const remember = async (entry: GoneEntry) => {
    await env.CACHE.put(cacheKey, JSON.stringify(entry), { expirationTtl: NEGATIVE_TTL_SECONDS });
    return fromGone(entry, now);
  };

  if (!row) {
    const purged = await env.DB.prepare(`SELECT 1 AS x FROM purged_keys WHERE key_hash = ?1`).bind(await sha256Hex(accessKey)).first();
    return remember({ g: purged ? "purged" : "unknown" });
  }
  if (row.owner_deleted_at !== null && row.owner_deleted_at !== undefined) return remember({ g: "account_deleted" });
  if (row.deleted_at !== null && row.deleted_at !== undefined) {
    return remember({ g: "deleted", formId: String(row.id), ownerId: String(row.owner_id), name: String(row.name), deletedAt: Number(row.deleted_at) });
  }

  const form: CachedForm = {
    v: 3,
    formId: String(row.id),
    ownerId: String(row.owner_id),
    name: String(row.name),
    status: row.owner_active !== 1 ? "blocked" : (row.status as CachedForm["status"]),
    redirectUrl: (row.redirect_url as string) ?? null,
    defaultSubject: (row.default_subject as string) ?? null,
    honeypot: row.honeypot_enabled === 1,
    spamFilter: row.spam_filter_enabled === 1,
    allowedDomains: parseAllowedDomains(row.allowed_domains),
    allowServerSide: row.allow_server_side === 1,
    captcha: {
      provider: toProvider(row.captcha_provider),
      secretEnc: (row.captcha_secret_enc as string | null) ?? null,
      minScore: typeof row.recaptcha_min_score === "number" ? row.recaptcha_min_score : 0.5,
    },
    spamLevel: row.spam_level === "strict" ? "strict" : "basic",
    showVisitorIp: row.show_visitor_ip === 1,
    allowCcField: row.allow_cc_field === 1,
    allowWebhookField: row.allow_webhook_field === 1,
    uploadsEnabled: row.uploads_enabled === 1,
  };
  await env.CACHE.put(cacheKey, JSON.stringify(form), { expirationTtl: CACHE_TTL_SECONDS });
  return { kind: "live", form };
}

/** The single source of truth for "may this address receive this form's notifications?". */
export async function deliverableRecipients(env: Env, formId: string, addressId?: string) {
  const { results } = await env.DB.prepare(
    `SELECT a.id AS address_id, a.email
       FROM form_recipients fr
       JOIN recipient_addresses a ON a.id = fr.address_id
      WHERE fr.form_id = ?1
        AND (?2 IS NULL OR a.id = ?2)
        AND ${DELIVERABLE_SQL}`,
  )
    .bind(formId, addressId ?? null)
    .all<{ address_id: string; email: string }>();
  return results.map((r) => ({ addressId: r.address_id, email: r.email }));
}
