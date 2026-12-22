import { encryptSecret } from "../crypto";
import type { Env } from "../env";
import { isDev } from "../env";
import { isCaptchaTestSecret } from "../captcha";
import { idAt, newId } from "../ids";
import { AppError, bad, notFound, optText, optUrl } from "./errors";
import { getPlan } from "./plans";
import { DAY_MS, expiresAtForForm, GRACE_PERIOD_DAYS } from "../retention";
import { ADDRESS_STATUS_SQL, DELIVERABLE_SQL, deliverableRecipients } from "../forms";
import { parseAllowedDomains } from "../origin";
import { looksLikeEmail } from "../parse";
import { featureLimits, EMAIL_TEMPLATES, SPAM_LEVELS, type EmailTemplate, type RecipientDelivery, type SpamLevel } from "./features";
import {
  CONDITION_LIMITS,
  CONDITION_OPS_WITH_VALUE,
  CUSTOM_TEMPLATE_MAX_BYTES,
  RETENTION_OPTIONS,
  type DeletedFormSummary,
  type FormDetail,
  type FormSummary,
  type FormUsage,
  type LinkedEmail,
  type RecipientCondition,
  type RecipientRule,
  type RestoreFormResult,
} from "./types";
import { sanitizeEmailHtml, utf8Bytes } from "../email/customHtml";
import { conditionFromRow } from "../notifications/rules";
import { AUTORESPONDER_LIMITS, autoresponderTextProblem, INTRO_TEXT_MAX } from "./validation";
import { uploadsAvailable } from "../integrations/availability";
import { mergeSpamRules, parseSpamRules, spamRulesColumn } from "../spamRules";

export type { FormSummary };

export const RETENTION_CHOICES = RETENTION_OPTIONS;
export const CAPTCHA_PROVIDERS = ["none", "turnstile", "hcaptcha", "recaptcha"] as const;
type Captcha = (typeof CAPTCHA_PROVIDERS)[number];
const CAPTCHA_NAMES: Record<Captcha, string> = { none: "", turnstile: "Turnstile", hcaptcha: "hCaptcha", recaptcha: "reCAPTCHA" };

/** Drop the KV snapshot that /submit reads, so changes apply at once instead of after the 60 s TTL. */
export async function invalidateForm(env: Env, accessKey: string) {
  await env.CACHE.delete(`key:${accessKey}`);
}

export async function invalidateOwnerForms(env: Env, ownerId: string) {
  const { results } = await env.DB.prepare(`SELECT access_key FROM forms WHERE owner_id = ?1`)
    .bind(ownerId)
    .all<{ access_key: string }>();
  await Promise.all(results.map((r) => invalidateForm(env, r.access_key)));
}

export async function listForms(env: Env, ownerId: string): Promise<FormSummary[]> {
  const { results } = await env.DB.prepare(
    `SELECT f.id, f.name, f.website, f.status, f.access_key, f.submission_count, f.spam_count,
            f.last_submission_at, f.created_at,
            (SELECT COUNT(*) FROM form_recipients fr WHERE fr.form_id = f.id) AS recipient_count
       FROM forms f
      WHERE f.owner_id = ?1 AND f.deleted_at IS NULL
      ORDER BY f.sort_order IS NULL, f.sort_order, f.id DESC`,
  )
    .bind(ownerId)
    .all<Record<string, any>>();
  return results.map((r) => ({
    id: r.id,
    name: r.name,
    website: r.website,
    status: r.status,
    accessKey: r.access_key,
    submissionCount: r.submission_count,
    spamCount: r.spam_count,
    lastSubmissionAt: r.last_submission_at,
    createdAt: r.created_at,
    recipientCount: r.recipient_count,
  }));
}

/** Most forms one reorder call may list (D1 batches stay small; far above any real account). */
export const MAX_REORDER = 500;

/**
 * Save the owner's drag-and-drop order. `ids` is the new order, top first. Every id must be one of this owner's
 * live forms (else 404, nothing changes). Forms not listed (say, created in another tab meanwhile) lose their
 * place and sort after the listed ones, newest first.
 */
export async function reorderForms(env: Env, ownerId: string, ids: string[]) {
  const list = [...new Set(ids)];
  if (list.length !== ids.length) throw bad("Each form can appear only once.", "ids");
  if (list.length === 0) throw bad("Send at least one form.", "ids");
  if (list.length > MAX_REORDER) throw bad(`Reorder at most ${MAX_REORDER} forms at a time.`, "ids");
  const { results } = await env.DB.prepare(`SELECT id FROM forms WHERE owner_id = ?1 AND deleted_at IS NULL`)
    .bind(ownerId)
    .all<{ id: string }>();
  const mine = new Set(results.map((r) => r.id));
  if (list.some((id) => !mine.has(id))) throw notFound("Form not found.");
  // One batch = one transaction: the list never ends up half reordered.
  await env.DB.batch([
    env.DB.prepare(`UPDATE forms SET sort_order = NULL WHERE owner_id = ?1 AND sort_order IS NOT NULL`).bind(ownerId),
    ...list.map((id, i) => env.DB.prepare(`UPDATE forms SET sort_order = ?3 WHERE id = ?1 AND owner_id = ?2`).bind(id, ownerId, i)),
  ]);
  return { ordered: list.length };
}

interface FormRow {
  id: string; owner_id: string; access_key: string; name: string; website: string | null; status: string;
  status_reason: string | null; allowed_domains: string | null; redirect_url: string | null;
  retention_days: number | null; default_subject: string | null; from_name: string | null;
  captcha_provider: string; captcha_secret_enc: string | null; honeypot_enabled: number; spam_filter_enabled: number;
  allow_server_side: number; recaptcha_min_score: number;
  keep_forever: number; reply_to: string | null; intro_text: string | null; email_template: string; email_grouping: number;
  show_visitor_ip: number; spam_level: string; allow_cc_field: number; allow_webhook_field: number; uploads_enabled: number;
  autoresponder_enabled: number; autoresponder_from_name: string | null; autoresponder_subject: string | null;
  autoresponder_message: string | null; autoresponder_reply_to: string | null; autoresponder_daily_cap: number | null;
  submission_count: number; spam_count: number; last_submission_at: number | null; created_at: number; updated_at: number;
  spam_rules: string | null;
}

async function formRow(env: Env, ownerId: string, formId: string): Promise<FormRow> {
  const row = await env.DB.prepare(
    `SELECT id, owner_id, access_key, name, website, status, status_reason, allowed_domains, redirect_url, retention_days,
            default_subject, from_name, captcha_provider, captcha_secret_enc, honeypot_enabled, spam_filter_enabled,
            allow_server_side, recaptcha_min_score, keep_forever, reply_to, intro_text, email_template, email_grouping,
            show_visitor_ip, spam_level, allow_cc_field, allow_webhook_field, uploads_enabled, autoresponder_enabled,
            autoresponder_from_name, autoresponder_subject, autoresponder_message, autoresponder_reply_to, autoresponder_daily_cap,
            submission_count, spam_count, last_submission_at, created_at, updated_at, spam_rules
       FROM forms WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NULL`,
  )
    .bind(formId, ownerId)
    .first<FormRow>();
  if (!row) throw notFound("Form not found.");
  return row;
}

/** Ownership check used by the submissions endpoints. */
export async function assertFormOwner(env: Env, ownerId: string, formId: string) {
  const row = await formRow(env, ownerId, formId);
  return { id: row.id, name: row.name, accessKey: row.access_key };
}

export async function getFormDetail(env: Env, ownerId: string, formId: string): Promise<FormDetail> {
  const r = await formRow(env, ownerId, formId);
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.email, ${ADDRESS_STATUS_SQL} AS status, fr.delivery, fr.cond_field, fr.cond_op, fr.cond_value, fr.frequency
       FROM form_recipients fr JOIN recipient_addresses a ON a.id = fr.address_id
      WHERE fr.form_id = ?1 AND a.owner_id = ?2
      ORDER BY a.email`,
  )
    .bind(formId, ownerId)
    .all<{
      id: string; email: string; status: LinkedEmail["status"]; delivery: string;
      cond_field: string | null; cond_op: string | null; cond_value: string | null; frequency: string;
    }>();
  const extra = await env.DB.prepare(`SELECT digest_hour, custom_template, email_show_empty, email_context FROM forms WHERE id = ?1`)
    .bind(formId)
    .first<{ digest_hour: number; custom_template: string | null; email_show_empty: number; email_context: number }>();
  let allowedDomains: string[] = [];
  try {
    allowedDomains = r.allowed_domains ? JSON.parse(r.allowed_domains) : [];
  } catch {
    /* keep empty */
  }
  return {
    id: r.id,
    name: r.name,
    website: r.website,
    accessKey: r.access_key,
    status: r.status,
    statusReason: r.status_reason,
    submissionCount: r.submission_count,
    spamCount: r.spam_count,
    lastSubmissionAt: r.last_submission_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    settings: {
      defaultSubject: r.default_subject,
      fromName: r.from_name,
      redirectUrl: r.redirect_url,
      honeypot: r.honeypot_enabled === 1,
      spamFilter: r.spam_filter_enabled === 1,
      captchaProvider: r.captcha_provider,
      captchaSecretSet: r.captcha_secret_enc !== null, // the secret itself is write-only
      allowedDomains,
      allowServerSide: r.allow_server_side === 1,
      recaptchaMinScore: r.recaptcha_min_score,
      retentionDays: r.retention_days,
      keepForever: r.keep_forever === 1,
      replyTo: r.reply_to,
      introText: r.intro_text,
      emailTemplate: (EMAIL_TEMPLATES as readonly string[]).includes(r.email_template) ? (r.email_template as EmailTemplate) : "table",
      emailGrouping: r.email_grouping === 1,
      showVisitorIp: r.show_visitor_ip === 1,
      spamLevel: r.spam_level === "strict" ? "strict" : "basic",
      allowCcField: r.allow_cc_field === 1,
      allowWebhookField: r.allow_webhook_field === 1,
      uploadsEnabled: r.uploads_enabled === 1,
      autoresponder: {
        enabled: r.autoresponder_enabled === 1,
        fromName: r.autoresponder_from_name,
        subject: r.autoresponder_subject,
        intro: r.autoresponder_message,
        replyTo: r.autoresponder_reply_to,
        dailyCap: r.autoresponder_daily_cap,
      },
      spamRules: parseSpamRules(r.spam_rules),
      digestHour: extra?.digest_hour ?? 8,
      emailTemplateHtml: extra?.custom_template ?? null,
      emailShowEmpty: extra?.email_show_empty === 1,
      emailContext: extra?.email_context === 1,
    },
    recipients: results.map((a) => ({
      id: a.id,
      email: a.email,
      status: a.status,
      delivery: (a.delivery === "cc" || a.delivery === "bcc" ? a.delivery : "to") as RecipientDelivery,
      condition: conditionFromRow(a.cond_field, a.cond_op, a.cond_value),
      frequency: a.frequency === "daily" ? ("daily" as const) : ("instant" as const),
    })),
  };
}

/**
 * Validate a recipient selection: owned by this owner, able to get mail, de-duplicated and within the plan limit. An
 * address already on `formId` may stay whatever its state, so one that bounced later doesn't block saving the others.
 */
async function checkRecipients(env: Env, ownerId: string, planId: string, ids: unknown, formId: string | null = null): Promise<string[]> {
  if (!Array.isArray(ids)) throw bad("Choose at least one recipient.", "recipientIds");
  const unique = [...new Set(ids.filter((x): x is string => typeof x === "string"))];
  if (unique.length === 0) throw bad("Choose at least one verified email to receive submissions.", "recipientIds");
  const plan = await getPlan(env, planId);
  if (unique.length > plan.recipientsPerForm) {
    throw bad(
      `Your ${plan.name} plan allows ${plan.recipientsPerForm} recipient${plan.recipientsPerForm === 1 ? "" : "s"} per form.`,
      "recipientIds",
    );
  }
  const { results } = await env.DB.prepare(
    `SELECT a.id FROM recipient_addresses a
      WHERE a.owner_id = ?1 AND a.id IN (SELECT value FROM json_each(?2))
        AND (${DELIVERABLE_SQL} OR EXISTS (SELECT 1 FROM form_recipients fr WHERE fr.form_id = ?3 AND fr.address_id = a.id))`,
  )
    .bind(ownerId, JSON.stringify(unique), formId)
    .all<{ id: string }>();
  if (results.length !== unique.length) throw bad("Only verified linked emails can receive submissions.", "recipientIds");
  return unique;
}

/** Form names are unique per account. Two forms called "Contact" make submissions, emails and exports easy to mix up. */
export const FORM_NAME_MAX = 120;
const UNTITLED = "Untitled form";
const NAME_INDEX = "idx_forms_owner_name";

/** How names are compared: Unicode forms, case and runs of spaces are ignored. Mirrored in the dashboard. */
export function formNameKey(name: string): string {
  return name.normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase();
}

/** A form name from input: trimmed, spaces collapsed, at most FORM_NAME_MAX characters. Empty gives null. */
function cleanFormName(v: unknown): string | null {
  const s = optText(v, FORM_NAME_MAX, "name");
  return s ? s.replace(/\s+/g, " ") : null;
}

/** Name keys of the owner's live forms, leaving out `exceptId` (the form being renamed). */
async function takenNames(env: Env, ownerId: string, exceptId?: string): Promise<Set<string>> {
  const { results } = await env.DB.prepare(`SELECT id, name FROM forms WHERE owner_id = ?1 AND deleted_at IS NULL`)
    .bind(ownerId)
    .all<{ id: string; name: string }>();
  return new Set(results.filter((r) => r.id !== exceptId).map((r) => formNameKey(r.name)));
}

function nameTaken(name: string) {
  return new AppError(409, `You already have a form called "${name}". Pick another name.`, "name");
}

/** The first free name in the series base + suffix(1), base + suffix(2)… (by default base, "base 2", "base 3"…), cut to fit. */
export function firstFreeName(base: string, taken: Set<string>, suffix: (n: number) => string = (n) => (n === 1 ? "" : ` ${n}`)): string {
  for (let n = 1; ; n++) {
    const end = suffix(n);
    const name = base.slice(0, FORM_NAME_MAX - end.length).trimEnd() + end;
    if (!taken.has(formNameKey(name))) return name;
  }
}

/** Turn the unique-index error from a race (two saves at once) into the same message as the normal check. */
async function guardName<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof Error && e.message.includes("UNIQUE constraint failed") && e.message.includes(NAME_INDEX)) throw nameTaken(name);
    throw e;
  }
}

/** Resolve the name for a new or renamed form: a given name must be free; no name picks the next "Untitled form". */
async function resolveFormName(env: Env, ownerId: string, raw: unknown, exceptId?: string): Promise<string> {
  const given = cleanFormName(raw);
  const taken = await takenNames(env, ownerId, exceptId);
  if (!given) return firstFreeName(UNTITLED, taken);
  if (taken.has(formNameKey(given))) throw nameTaken(given);
  return given;
}

export async function createForm(
  env: Env,
  owner: { id: string; plan: string },
  input: { name?: unknown; website?: unknown; recipientIds?: unknown },
) {
  const name = await resolveFormName(env, owner.id, input.name);
  const website = optUrl(input.website, "website");
  const recipients = await checkRecipients(env, owner.id, owner.plan, input.recipientIds);
  const plan = await getPlan(env, owner.plan);
  if (plan.maxForms !== null) {
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM forms WHERE owner_id = ?1 AND deleted_at IS NULL`)
      .bind(owner.id)
      .first<{ n: number }>();
    if ((n?.n ?? 0) >= plan.maxForms) throw new AppError(403, `Your plan allows ${plan.maxForms} forms.`);
  }
  return insertForm(env, owner.id, name, website, recipients);
}

/** Insert a form and link recipients in one batch. Used by "create form" and by first sign-in. */
export async function insertForm(env: Env, ownerId: string, name: string, website: string | null, addressIds: string[]) {
  const id = newId("frm");
  const accessKey = crypto.randomUUID();
  const now = Date.now();
  await guardName(name, () =>
    env.DB.batch([
      env.DB.prepare(
        `INSERT INTO forms (id, owner_id, access_key, name, website, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
      ).bind(id, ownerId, accessKey, name, website, now),
      ...addressIds.map((a) =>
        env.DB.prepare(`INSERT INTO form_recipients (form_id, address_id, created_at) VALUES (?1, ?2, ?3)`).bind(id, a, now),
      ),
    ]),
  );
  await invalidateForm(env, accessKey); // clears a possible negative-cache entry
  return { id, accessKey };
}

/** Allowed domains as typed: bare host names, or "*.example.com" for a domain and all its subdomains (origin.ts hostMatches). */
export function normDomains(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,;]+/) : [];
  const out = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    let d = raw.trim().toLowerCase();
    if (!d) continue;
    d = d.replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "");
    const wildcard = d.startsWith("*.");
    if (wildcard) d = d.slice(2);
    let host: string;
    try {
      host = new URL(`https://${d}`).hostname;
    } catch {
      throw bad(`"${raw.slice(0, 60)}" is not a valid domain.`, "allowedDomains");
    }
    if ((!host.includes(".") && host !== "localhost") || host.includes("*")) throw bad(`"${raw.slice(0, 60)}" is not a valid domain.`, "allowedDomains");
    out.add(wildcard ? `*.${host}` : host);
  }
  if (out.size > MAX_ALLOWED_DOMAINS) throw bad(`Add at most ${MAX_ALLOWED_DOMAINS} domains.`, "allowedDomains");
  return [...out];
}

export const MAX_ALLOWED_DOMAINS = 20;

export interface SettingsInput {
  name?: unknown;
  website?: unknown;
  recipientIds?: unknown;
  defaultSubject?: unknown;
  fromName?: unknown;
  redirectUrl?: unknown;
  honeypot?: unknown;
  spamFilter?: unknown;
  captchaProvider?: unknown;
  captchaSecret?: unknown; // "" or missing = keep the stored secret
  clearCaptchaSecret?: unknown;
  allowedDomains?: unknown;
  allowServerSide?: unknown;
  recaptchaMinScore?: unknown;
  retentionDays?: unknown;
  keepForever?: unknown;
  ccIds?: unknown;
  bccIds?: unknown;
  replyTo?: unknown;
  introText?: unknown;
  emailTemplate?: unknown;
  emailGrouping?: unknown;
  showVisitorIp?: unknown;
  spamLevel?: unknown;
  allowCcField?: unknown;
  allowWebhookField?: unknown;
  uploadsEnabled?: unknown;
  recipientRules?: unknown;
  digestHour?: unknown;
  emailTemplateHtml?: unknown;
  emailShowEmpty?: unknown;
  emailContext?: unknown;
  autoresponder?: {
    enabled?: unknown;
    fromName?: unknown;
    subject?: unknown;
    intro?: unknown;
    replyTo?: unknown;
    dailyCap?: unknown;
  };
  spamRules?: unknown;
}

const bool = (v: unknown, cur: number) => (v === undefined ? cur : v === true ? 1 : 0);

/** A multi-line plain-text value (intro texts): trims, keeps line breaks, caps the length. Empty becomes null. */
function optMultiline(v: unknown, max: number, field: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw bad("Invalid value.", field);
  const s = v.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
  if (!s) return null;
  if (s.length > max) throw bad(`Keep this under ${max} characters.`, field);
  return s;
}

/** One of this owner's verified, subscribed linked emails (for autoresponder Reply-To). */
async function verifiedOwnAddress(env: Env, ownerId: string, email: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS x FROM recipient_addresses a WHERE a.owner_id = ?1 AND a.email = ?2 AND ${DELIVERABLE_SQL}`,
  )
    .bind(ownerId, email.toLowerCase())
    .first();
  return !!row;
}

/** One-line text for a condition: controls and bidi characters out, spaces collapsed, trimmed. */
const condText = (s: string) => s.replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();

/**
 * W1-D: validate per-recipient rules against the form's recipients (`pool`). Returns normalised rules.
 * A condition needs a field name and, for is / is not / contains, a value.
 */
export function checkRecipientRules(input: unknown, pool: readonly string[]): RecipientRule[] {
  if (!Array.isArray(input) || input.length > 50) throw bad("Invalid recipient rules.", "recipientRules");
  const seen = new Set<string>();
  return input.map((raw) => {
    const r = raw as { id?: unknown; condition?: unknown; frequency?: unknown };
    if (typeof r.id !== "string" || !pool.includes(r.id) || seen.has(r.id)) throw bad("Rules must belong to recipients of this form.", "recipientRules");
    seen.add(r.id);
    const frequency = r.frequency === "daily" ? "daily" : r.frequency === "instant" ? "instant" : null;
    if (!frequency) throw bad("Pick instant or daily digest.", "recipientRules");
    let condition: RecipientCondition | null = null;
    if (r.condition !== null && r.condition !== undefined) {
      const c = r.condition as { field?: unknown; op?: unknown; value?: unknown };
      const field = typeof c.field === "string" ? condText(c.field) : "";
      if (!field) throw bad("Enter the field name for the condition.", "recipientRules");
      if (field.length > CONDITION_LIMITS.field) throw bad(`Keep the field name under ${CONDITION_LIMITS.field} characters.`, "recipientRules");
      const op = conditionFromRow(field, typeof c.op === "string" ? c.op : null, null)?.op;
      if (!op) throw bad("Pick a condition from the list.", "recipientRules");
      let value: string | null = null;
      if (CONDITION_OPS_WITH_VALUE.includes(op)) {
        value = typeof c.value === "string" ? condText(c.value) : "";
        if (!value) throw bad("Enter the value to compare with.", "recipientRules");
        if (value.length > CONDITION_LIMITS.value) throw bad(`Keep the value under ${CONDITION_LIMITS.value} characters.`, "recipientRules");
      }
      condition = { field, op, value };
    }
    return { id: r.id, condition, frequency };
  });
}

/**
 * W1-D: the custom template as stored: line endings normalised, at most CUSTOM_TEMPLATE_MAX_BYTES, sanitised
 * (tokens allowed in href/src, checked again at send time). Empty becomes null.
 */
export function cleanCustomTemplate(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") throw bad("Invalid value.", "emailTemplateHtml");
  const raw = v.replace(/\r\n?/g, "\n");
  if (utf8Bytes(raw) > CUSTOM_TEMPLATE_MAX_BYTES) throw bad("Keep the template under 20 KB.", "emailTemplateHtml");
  const clean = sanitizeEmailHtml(raw, { allowTokenUrls: true }).trim();
  return clean || null;
}

/** PATCH semantics: a missing key keeps the stored value; null clears an optional text value. */
export async function updateFormSettings(env: Env, owner: { id: string; plan: string }, formId: string, input: SettingsInput) {
  const cur = await formRow(env, owner.id, formId);
  const has = (k: keyof SettingsInput) => input[k] !== undefined;

  // A rename must not clash with another live form; changing only the case of the current name is fine.
  const name = has("name") ? await resolveFormName(env, owner.id, input.name, formId) : cur.name;
  const website = has("website") ? optUrl(input.website, "website") : cur.website;
  const defaultSubject = has("defaultSubject") ? optText(input.defaultSubject, 200, "defaultSubject") : cur.default_subject;
  const fromName = has("fromName") ? optText(input.fromName, 80, "fromName") : cur.from_name;
  const redirectUrl = has("redirectUrl") ? optUrl(input.redirectUrl, "redirectUrl") : cur.redirect_url;
  const honeypot = has("honeypot") ? (input.honeypot === false ? 0 : 1) : cur.honeypot_enabled;
  const spamFilter = has("spamFilter") ? (input.spamFilter === false ? 0 : 1) : cur.spam_filter_enabled;

  const provider = (has("captchaProvider") ? input.captchaProvider : cur.captcha_provider) as Captcha;
  if (!CAPTCHA_PROVIDERS.includes(provider)) throw bad("Unknown captcha provider.", "captchaProvider");
  let secretEnc = cur.captcha_secret_enc;
  const newSecret = optText(input.captchaSecret, 500, "captchaSecret");
  if (provider === "none" || input.clearCaptchaSecret === true) secretEnc = null;
  if (provider !== "none" && newSecret) {
    if (!isDev(env) && isCaptchaTestSecret(newSecret)) {
      throw bad(`That's ${CAPTCHA_NAMES[provider]}'s public test key, which lets every request through. Paste your own secret key.`, "captchaSecret");
    }
    secretEnc = await encryptSecret(env, newSecret);
  }
  // /submit rejects a form whose captcha has no usable secret, so never save that state.
  if (provider !== "none" && !secretEnc) {
    throw bad(`Paste your ${CAPTCHA_NAMES[provider]} secret key to turn the captcha on.`, "captchaSecret");
  }

  let domains: string[];
  if (has("allowedDomains")) domains = normDomains(input.allowedDomains);
  else {
    try {
      domains = cur.allowed_domains ? JSON.parse(cur.allowed_domains) : [];
    } catch {
      domains = [];
    }
  }

  // Rule: the spam filter may only be off when a captcha or a domain allowlist guards the form.
  if (spamFilter === 0 && provider === "none" && domains.length === 0) {
    throw bad("Turn on a captcha or add allowed domains before switching the spam filter off.", "spamFilter");
  }

  const allowServerSide = has("allowServerSide") ? (input.allowServerSide === true ? 1 : 0) : cur.allow_server_side;
  let minScore = cur.recaptcha_min_score;
  if (has("recaptchaMinScore")) {
    const n = Number(input.recaptchaMinScore);
    if (!Number.isFinite(n) || n < 0 || n > 1) throw bad("Pick a score between 0 and 1.", "recaptchaMinScore");
    minScore = Math.round(n * 10) / 10;
  }

  let retention = cur.retention_days;
  if (has("retentionDays")) {
    if (input.retentionDays === null || input.retentionDays === "") retention = null;
    else {
      const n = Number(input.retentionDays);
      if (!RETENTION_CHOICES.includes(n as (typeof RETENTION_CHOICES)[number])) throw bad("Pick a retention period from the list.", "retentionDays");
      // The plan default is the ceiling (retention.ts caps it again at purge time).
      const plan = await getPlan(env, owner.plan);
      if (plan.defaultRetentionDays !== null && n > plan.defaultRetentionDays) {
        throw bad(`Your ${plan.name} plan keeps submissions for up to ${plan.defaultRetentionDays} days.`, "retentionDays");
      }
      retention = n;
    }
  }

  // ---- Feature-parity settings (plan gates: features.ts; availability: integrations/availability.ts)
  const limits = featureLimits(owner.plan);
  const replyTo = has("replyTo") ? optText(input.replyTo, 254, "replyTo") : cur.reply_to;
  if (replyTo && !looksLikeEmail(replyTo)) throw bad("Enter one email address.", "replyTo");
  const introText = has("introText") ? optMultiline(input.introText, INTRO_TEXT_MAX, "introText") : cur.intro_text;
  if (introText && introText !== cur.intro_text && !limits.notifications.introText) throw new AppError(403, "Intro text is not part of your plan.", "introText");
  let emailTemplate = cur.email_template;
  if (has("emailTemplate")) {
    const t = input.emailTemplate as EmailTemplate;
    if (!EMAIL_TEMPLATES.includes(t)) throw bad("Pick an email template from the list.", "emailTemplate");
    if (!limits.notifications.templates.includes(t)) throw new AppError(403, "This template is not part of your plan.", "emailTemplate");
    emailTemplate = t;
  }
  // W1-D: digest hour and custom HTML template (own UPDATE below, so the shared statements stay untouched).
  const w1d = await env.DB.prepare(`SELECT digest_hour, custom_template, email_show_empty, email_context FROM forms WHERE id = ?1`)
    .bind(formId)
    .first<{ digest_hour: number; custom_template: string | null; email_show_empty: number; email_context: number }>();
  // W1-E: two plain on/off email settings (every plan).
  const emailShowEmpty = bool(input.emailShowEmpty, w1d?.email_show_empty ?? 0);
  const emailContext = bool(input.emailContext, w1d?.email_context ?? 0);
  let digestHour = w1d?.digest_hour ?? 8;
  if (has("digestHour")) {
    const n = Number(input.digestHour);
    if (!Number.isInteger(n) || n < 0 || n > 23) throw bad("Pick an hour from 0 to 23.", "digestHour");
    digestHour = n;
  }
  let customTemplate = w1d?.custom_template ?? null;
  if (has("emailTemplateHtml")) {
    const next = cleanCustomTemplate(input.emailTemplateHtml);
    if (next && next !== customTemplate && !limits.notifications.customTemplate) {
      throw new AppError(403, "Custom HTML templates are not part of your plan.", "emailTemplateHtml");
    }
    customTemplate = next;
  }
  if (emailTemplate === "custom" && (has("emailTemplate") || has("emailTemplateHtml"))) {
    if (!limits.notifications.customTemplate) throw new AppError(403, "Custom HTML templates are not part of your plan.", "emailTemplate");
    if (!customTemplate) throw bad("Add your HTML before you choose the custom template.", "emailTemplateHtml");
  }
  const emailGrouping = bool(input.emailGrouping, cur.email_grouping);
  if (emailGrouping === 1 && cur.email_grouping === 0 && !limits.notifications.emailGrouping) throw new AppError(403, "Email grouping is not part of your plan.", "emailGrouping");
  const showVisitorIp = bool(input.showVisitorIp, cur.show_visitor_ip);
  if (showVisitorIp === 1 && cur.show_visitor_ip === 0 && !limits.notifications.visitorIp) throw new AppError(403, "Visitor IP is not part of your plan.", "showVisitorIp");
  let spamLevel = cur.spam_level as SpamLevel;
  if (has("spamLevel")) {
    if (!SPAM_LEVELS.includes(input.spamLevel as SpamLevel)) throw bad("Pick a spam level.", "spamLevel");
    spamLevel = input.spamLevel as SpamLevel;
    if (spamLevel === "strict" && !limits.spam.strict) throw new AppError(403, "Strict spam filtering is not part of your plan.", "spamLevel");
  }
  const allowCcField = bool(input.allowCcField, cur.allow_cc_field);
  if (allowCcField === 1 && cur.allow_cc_field === 0 && !limits.notifications.ccBcc) throw new AppError(403, "CC is not part of your plan.", "allowCcField");
  const allowWebhookField = bool(input.allowWebhookField, cur.allow_webhook_field);
  if (allowWebhookField === 1 && cur.allow_webhook_field === 0 && !limits.integrations.webhookField) {
    throw new AppError(403, "The webhook field is not part of your plan.", "allowWebhookField");
  }
  const uploadsEnabled = bool(input.uploadsEnabled, cur.uploads_enabled);
  if (uploadsEnabled === 1 && cur.uploads_enabled === 0) {
    if (!limits.uploads.enabled) throw new AppError(403, "File uploads are not part of your plan.", "uploadsEnabled");
    if (!uploadsAvailable(env)) throw new AppError(409, "File uploads are not available on this server yet.", "uploadsEnabled");
  }
  const keepForever = bool(input.keepForever, cur.keep_forever);
  if (keepForever === 1 && cur.keep_forever === 0 && !limits.retention.forever) {
    throw new AppError(403, "Keeping submissions forever is not part of your plan.", "keepForever");
  }

  // Autoresponder: guardrails per owner decision 2026-12-13 and T03.
  const ar = input.autoresponder ?? {};
  const arHas = (k: keyof NonNullable<SettingsInput["autoresponder"]>) => ar[k] !== undefined;
  const arEnabled = bool(ar.enabled, cur.autoresponder_enabled);
  const arFromName = arHas("fromName") ? optText(ar.fromName, AUTORESPONDER_LIMITS.fromName, "autoresponder.fromName") : cur.autoresponder_from_name;
  const arSubject = arHas("subject") ? optText(ar.subject, AUTORESPONDER_LIMITS.subject, "autoresponder.subject") : cur.autoresponder_subject;
  const arIntro = arHas("intro") ? optMultiline(ar.intro, AUTORESPONDER_LIMITS.intro, "autoresponder.intro") : cur.autoresponder_message;
  for (const [text, field] of [[arFromName, "autoresponder.fromName"], [arSubject, "autoresponder.subject"], [arIntro, "autoresponder.intro"]] as const) {
    const problem = text ? autoresponderTextProblem(text) : null;
    if (problem) throw bad(problem, field);
  }
  let arReplyTo = cur.autoresponder_reply_to;
  if (arHas("replyTo")) {
    arReplyTo = optText(ar.replyTo, 254, "autoresponder.replyTo");
    if (arReplyTo && !(await verifiedOwnAddress(env, owner.id, arReplyTo))) {
      throw bad("Reply-to must be one of your verified linked emails.", "autoresponder.replyTo");
    }
  }
  let arCap = cur.autoresponder_daily_cap;
  if (arHas("dailyCap")) {
    if (ar.dailyCap === null) arCap = null;
    else {
      const n = Number(ar.dailyCap);
      if (!Number.isInteger(n) || n < 1) throw bad("Enter a whole number of 1 or more.", "autoresponder.dailyCap");
      if (n > limits.autoresponder.dailyCapPerForm) throw bad(`Your plan allows up to ${limits.autoresponder.dailyCapPerForm} autoresponses per day.`, "autoresponder.dailyCap");
      arCap = n;
    }
  }
  if (arEnabled === 1) {
    if (cur.autoresponder_enabled === 0 && !limits.autoresponder.enabled) throw new AppError(403, "The autoresponder is not part of your plan.", "autoresponder.enabled");
    if (!arSubject) throw bad("Add a subject for the autoresponder.", "autoresponder.subject");
    if (limits.autoresponder.requireCaptcha && provider === "none") {
      throw bad("Turn on a captcha before you switch the autoresponder on. It stops bots from mailing strangers through your form.", "autoresponder.enabled");
    }
  }

  // Per-form spam rules (W1-B): normalised and plan-checked in spamRules.ts.
  const spamRules = has("spamRules") ? spamRulesColumn(mergeSpamRules(parseSpamRules(cur.spam_rules), input.spamRules, limits.spamRules)) : cur.spam_rules;

  const now = Date.now();
  const stmts = [
    env.DB.prepare(`UPDATE forms SET spam_rules = ?3 WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NULL`).bind(formId, owner.id, spamRules),
    env.DB.prepare(
      `UPDATE forms SET reply_to = ?3, intro_text = ?4, email_template = ?5, email_grouping = ?6, show_visitor_ip = ?7,
              spam_level = ?8, allow_cc_field = ?9, allow_webhook_field = ?10, uploads_enabled = ?11, keep_forever = ?12,
              autoresponder_enabled = ?13, autoresponder_from_name = ?14, autoresponder_subject = ?15,
              autoresponder_message = ?16, autoresponder_reply_to = ?17, autoresponder_daily_cap = ?18
        WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NULL`,
    ).bind(
      formId, owner.id, replyTo, introText, emailTemplate, emailGrouping, showVisitorIp, spamLevel, allowCcField,
      allowWebhookField, uploadsEnabled, keepForever, arEnabled, arFromName, arSubject, arIntro, arReplyTo, arCap,
    ),
    env.DB.prepare(
      `UPDATE forms SET name = ?3, website = ?4, default_subject = ?5, from_name = ?6, redirect_url = ?7,
              honeypot_enabled = ?8, spam_filter_enabled = ?9, captcha_provider = ?10, captcha_secret_enc = ?11,
              allowed_domains = ?12, retention_days = ?13, updated_at = ?14, allow_server_side = ?15, recaptcha_min_score = ?16
        WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NULL`,
    ).bind(
      formId, owner.id, name, website, defaultSubject, fromName, redirectUrl, honeypot, spamFilter, provider, secretEnc,
      domains.length ? JSON.stringify(domains) : null, retention, now, allowServerSide, minScore,
    ),
  ];
  let selected: string[] | null = null;
  let deliveryStmt: D1PreparedStatement | null = null;
  if (has("recipientIds")) selected = await checkRecipients(env, owner.id, owner.plan, input.recipientIds, formId);
  if (has("ccIds") || has("bccIds")) {
    if (!limits.notifications.ccBcc) throw new AppError(403, "CC and BCC are not part of your plan.", "ccIds");
    const pool = selected ?? (await env.DB.prepare(`SELECT address_id FROM form_recipients WHERE form_id = ?1`).bind(formId).all<{ address_id: string }>()).results.map((r) => r.address_id);
    const ids = (v: unknown, field: string) => {
      if (v === undefined) return null;
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !pool.includes(x))) throw bad("CC and BCC must be recipients of this form.", field);
      return new Set(v as string[]);
    };
    const cc = ids(input.ccIds, "ccIds") ?? new Set<string>();
    const bcc = ids(input.bccIds, "bccIds") ?? new Set<string>();
    if ([...cc].some((x) => bcc.has(x))) throw bad("An address can be CC or BCC, not both.", "bccIds");
    if (pool.every((x) => cc.has(x) || bcc.has(x))) throw bad("Keep at least one recipient in To.", "ccIds");
    // Pushed after the recipient insert below (same batch). Addresses not listed go back to "to".
    deliveryStmt = (
      env.DB.prepare(
        `UPDATE form_recipients SET delivery = CASE WHEN address_id IN (SELECT value FROM json_each(?2)) THEN 'cc'
                                                    WHEN address_id IN (SELECT value FROM json_each(?3)) THEN 'bcc' ELSE 'to' END
          WHERE form_id = (SELECT id FROM forms WHERE id = ?1 AND owner_id = ?4)`,
      ).bind(formId, JSON.stringify([...cc]), JSON.stringify([...bcc]), owner.id)
    );
  }
  if (selected) {
    const recipients = selected;
    const placeholders = recipients.map((_, i) => `?${i + 3}`).join(",");
    stmts.push(
      env.DB.prepare(
        `DELETE FROM form_recipients
          WHERE form_id = (SELECT id FROM forms WHERE id = ?1 AND owner_id = ?2)
            AND address_id NOT IN (${placeholders})`,
      ).bind(formId, owner.id, ...recipients),
      ...recipients.map((a) =>
        env.DB.prepare(`INSERT OR IGNORE INTO form_recipients (form_id, address_id, created_at) VALUES (?1, ?2, ?3)`).bind(formId, a, now),
      ),
    );
  }
  if (deliveryStmt) stmts.push(deliveryStmt);
  stmts.push(
    env.DB.prepare(
      `UPDATE forms SET digest_hour = ?3, custom_template = ?4, email_show_empty = ?5, email_context = ?6
        WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NULL`,
    ).bind(formId, owner.id, digestHour, customTemplate, emailShowEmpty, emailContext),
  );
  if (has("recipientRules")) {
    // W1-D: after the recipient insert above (same batch), so rules can name a recipient added in this save.
    const pool =
      selected ?? (await env.DB.prepare(`SELECT address_id FROM form_recipients WHERE form_id = ?1`).bind(formId).all<{ address_id: string }>()).results.map((r) => r.address_id);
    const rules = checkRecipientRules(input.recipientRules, pool);
    if (rules.some((r) => r.condition) && !limits.notifications.routingRules) throw new AppError(403, "Routing rules are not part of your plan.", "recipientRules");
    if (rules.some((r) => r.frequency === "daily") && !limits.notifications.dailyDigest) throw new AppError(403, "The daily digest is not part of your plan.", "recipientRules");
    for (const r of rules) {
      stmts.push(
        env.DB.prepare(
          `UPDATE form_recipients SET cond_field = ?3, cond_op = ?4, cond_value = ?5, frequency = ?6
            WHERE form_id = (SELECT id FROM forms WHERE id = ?1 AND owner_id = ?7) AND address_id = ?2`,
        ).bind(formId, r.id, r.condition?.field ?? null, r.condition?.op ?? null, r.condition?.value ?? null, r.frequency, owner.id),
      );
    }
  }
  // null = the plan's default, which is also the longest a plan allows.
  const days = (forever: number, d: number | null) => (forever ? Infinity : (d ?? Number.MAX_SAFE_INTEGER));
  if (days(keepForever, retention) < days(cur.keep_forever, cur.retention_days)) {
    // Shorter than before: re-date the stored submissions (after the forms UPDATE in the same batch), and the cron
    // deletes what is now past its date. Longer needs nothing: the cron re-checks every row before it deletes it.
    stmts.push(
      env.DB.prepare(
        `UPDATE submissions SET expires_at = ${expiresAtForForm("?1", "submissions.created_at", "submissions.is_spam")}
          WHERE form_id = ?1 AND owner_id = ?2`,
      ).bind(formId, owner.id),
    );
  }
  await guardName(name, () => env.DB.batch(stmts));
  await invalidateForm(env, cur.access_key);
  return getFormDetail(env, owner.id, formId);
}

/**
 * Copy a form: same settings and recipients, a new access key, no submissions, no integrations (their secrets
 * and URLs stay with the source form). The captcha secret is copied
 * as its encrypted value, so the copy keeps working without the owner pasting it again.
 */
export async function duplicateForm(env: Env, owner: { id: string; plan: string }, formId: string) {
  const src = await formRow(env, owner.id, formId); // ownership + not deleted
  // A copy of a blocked form would start out active with the same recipients and settings: an admin block
  // must not be undone by duplicating. (Paused forms may be copied; the owner paused them.)
  if (src.status === "blocked") throw new AppError(403, "This form was blocked by an administrator. Contact support.");
  const plan = await getPlan(env, owner.plan);
  if (plan.maxForms !== null) {
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM forms WHERE owner_id = ?1 AND deleted_at IS NULL`)
      .bind(owner.id)
      .first<{ n: number }>();
    if ((n?.n ?? 0) >= plan.maxForms) throw new AppError(403, `Your plan allows ${plan.maxForms} forms.`);
  }
  // "Contact (copy)", then "Contact (copy 2)", "Contact (copy 3)"…
  const name = firstFreeName(src.name, await takenNames(env, owner.id), (n) => (n === 1 ? " (copy)" : ` (copy ${n})`));
  const id = newId("frm");
  const accessKey = crypto.randomUUID();
  const now = Date.now();
  await guardName(name, () => env.DB.batch([
    env.DB.prepare(
      `INSERT INTO forms (id, owner_id, access_key, name, website, allowed_domains, redirect_url, success_title, success_message,
              store_submissions, retention_days, allow_server_side, allow_webhook_field, allow_cc_field, hourly_limit,
              default_subject, from_name, intro_text, email_template, custom_template, captcha_provider, captcha_secret_enc,
              recaptcha_min_score, honeypot_enabled, spam_filter_enabled, spam_action, spam_keywords, blocked_emails,
              autoresponder_enabled, autoresponder_from_name, autoresponder_subject, autoresponder_message,
              autoresponder_include_copy, autoresponder_logo_url, autoresponder_reply_to, reply_to, show_visitor_ip,
              email_grouping, spam_level, keep_forever, uploads_enabled, autoresponder_daily_cap, spam_rules, created_at, updated_at)
       SELECT ?3, owner_id, ?4, ?6, website, allowed_domains, redirect_url, success_title, success_message,
              store_submissions, retention_days, allow_server_side, allow_webhook_field, allow_cc_field, hourly_limit,
              default_subject, from_name, intro_text, email_template, custom_template, captcha_provider, captcha_secret_enc,
              recaptcha_min_score, honeypot_enabled, spam_filter_enabled, spam_action, spam_keywords, blocked_emails,
              autoresponder_enabled, autoresponder_from_name, autoresponder_subject, autoresponder_message,
              autoresponder_include_copy, autoresponder_logo_url, autoresponder_reply_to, reply_to, show_visitor_ip,
              email_grouping, spam_level, keep_forever, uploads_enabled, autoresponder_daily_cap, spam_rules, ?5, ?5
         FROM forms WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NULL AND status <> 'blocked'`,
    ).bind(formId, owner.id, id, accessKey, now, name),
    env.DB.prepare(
      `INSERT INTO form_recipients (form_id, address_id, created_at, delivery)
       SELECT ?3, fr.address_id, ?4, fr.delivery FROM form_recipients fr JOIN forms f ON f.id = fr.form_id
        WHERE fr.form_id = ?1 AND f.owner_id = ?2`,
    ).bind(formId, owner.id, id, now),
    // W1-D: digest hour and each recipient's condition and frequency.
    env.DB.prepare(
      `UPDATE forms SET (digest_hour, email_show_empty, email_context) =
              (SELECT digest_hour, email_show_empty, email_context FROM forms WHERE id = ?1 AND owner_id = ?2)
        WHERE id = ?3 AND owner_id = ?2`,
    ).bind(
      formId,
      owner.id,
      id,
    ),
    env.DB.prepare(
      `UPDATE form_recipients AS n SET (cond_field, cond_op, cond_value, frequency) =
              (SELECT o.cond_field, o.cond_op, o.cond_value, o.frequency FROM form_recipients o WHERE o.form_id = ?1 AND o.address_id = n.address_id)
        WHERE n.form_id = ?2`,
    ).bind(formId, id),
  ]));
  await invalidateForm(env, accessKey);
  return { id, accessKey };
}

/** Owner pause/resume. A form blocked by an admin cannot be resumed here. */
export async function setFormPaused(env: Env, ownerId: string, formId: string, paused: boolean) {
  const current = await formRow(env, ownerId, formId);
  if (current.status === "blocked") throw new AppError(403, "This form was blocked by an administrator. Contact support.");
  const now = Date.now();
  await env.DB.prepare(
    `UPDATE forms SET status = ?3, status_reason = ?4, status_changed_at = ?5, updated_at = ?5
      WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NULL`,
  )
    .bind(formId, ownerId, paused ? "paused" : "active", paused ? "owner" : null, now)
    .run();
  await invalidateForm(env, current.access_key);
}

/**
 * Soft delete: the KV entry goes at once, so /submit answers "this form was deleted" within a minute. The row stays
 * for GRACE_PERIOD_DAYS, during which restoreForm brings it back with the same key; then the purge job removes it.
 */
export async function deleteForm(env: Env, ownerId: string, formId: string, now = Date.now()) {
  const current = await formRow(env, ownerId, formId);
  await env.DB.batch([
    env.DB.prepare(`UPDATE forms SET deleted_at = ?3, updated_at = ?3 WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NULL`).bind(
      formId,
      ownerId,
      now,
    ),
    // A fresh deletion starts with no "still in use" history (and a fresh email allowance).
    env.DB.prepare(`DELETE FROM deleted_form_hits WHERE form_id = ?1`).bind(formId),
  ]);
  await invalidateForm(env, current.access_key);
}

/** Forms deleted inside the grace period, newest first, with what sites sent them since. */
export async function listDeletedForms(env: Env, ownerId: string, now = Date.now()): Promise<DeletedFormSummary[]> {
  const { results } = await env.DB.prepare(
    `SELECT f.id, f.name, f.website, f.deleted_at, f.submission_count, h.hits, h.last_at AS hit_at, h.last_from AS hit_from
       FROM forms f LEFT JOIN deleted_form_hits h ON h.form_id = f.id
      WHERE f.owner_id = ?1 AND f.deleted_at IS NOT NULL AND f.deleted_at > ?2
      ORDER BY f.deleted_at DESC, f.id DESC LIMIT 200`,
  )
    .bind(ownerId, now - GRACE_PERIOD_DAYS * DAY_MS)
    .all<{
      id: string; name: string; website: string | null; deleted_at: number; submission_count: number;
      hits: number | null; hit_at: number | null; hit_from: string | null;
    }>();
  return results.map((r) => ({
    id: r.id,
    name: r.name,
    website: r.website,
    deletedAt: r.deleted_at,
    restoreUntil: r.deleted_at + GRACE_PERIOD_DAYS * DAY_MS,
    submissionCount: r.submission_count,
    missed: r.hits && r.hit_at ? { count: r.hits, lastAt: r.hit_at, from: r.hit_from } : null,
  }));
}

/**
 * Undo a delete inside the grace period. The form comes back exactly as it was, with the same access key, so a
 * site that still has the key starts working again without any change. If a newer form took the name meanwhile,
 * the restored one is called "Name (restored)". Restoring a live form is a no-op (double click, second tab).
 */
export async function restoreForm(env: Env, owner: { id: string; plan: string }, formId: string, now = Date.now()): Promise<RestoreFormResult> {
  const row = await env.DB.prepare(`SELECT id, name, access_key, deleted_at FROM forms WHERE id = ?1 AND owner_id = ?2`)
    .bind(formId, owner.id)
    .first<{ id: string; name: string; access_key: string; deleted_at: number | null }>();
  if (!row) throw notFound("Form not found.");
  const cutoff = now - GRACE_PERIOD_DAYS * DAY_MS;
  const done = async (name: string) => ({
    id: row.id,
    name,
    accessKey: row.access_key,
    renamed: name !== row.name,
    deliverableRecipients: (await deliverableRecipients(env, row.id)).length,
  });
  if (row.deleted_at === null) return done(row.name);
  if (row.deleted_at <= cutoff) throw new AppError(410, `The ${GRACE_PERIOD_DAYS} days to restore this form have passed.`);

  const plan = await getPlan(env, owner.plan);
  const limit = plan.maxForms;
  const overLimit = () => new AppError(403, `Your plan allows ${limit} forms. Delete one to restore this one.`);
  const liveForms = async () =>
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM forms WHERE owner_id = ?1 AND deleted_at IS NULL`).bind(owner.id).first<{ n: number }>())?.n ?? 0;
  if (limit !== null && (await liveForms()) >= limit) throw overLimit();

  // "Contact" if it is free, else "Contact (restored)", "Contact (restored 2)"… A create or rename can take the name
  // between the check and the update; then the next free name is tried once more (the restore box has no name field).
  const restoredName = async () =>
    firstFreeName(row.name, await takenNames(env, owner.id), (n) => (n === 1 ? "" : n === 2 ? " (restored)" : ` (restored ${n - 1})`));
  const attempt = (name: string) =>
    guardName(name, () =>
      env.DB.batch([
        // The plan limit is checked inside the update, so two restores (or a restore and a create) at once can't both pass it.
        env.DB.prepare(
          `UPDATE forms SET deleted_at = NULL, name = ?3, updated_at = ?4
            WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NOT NULL AND deleted_at > ?5
              AND (?6 IS NULL OR (SELECT COUNT(*) FROM forms WHERE owner_id = ?2 AND deleted_at IS NULL) < ?6)`,
        ).bind(formId, owner.id, name, now, cutoff, limit),
        // Only once the form is live again: a form that stays deleted keeps its counts (and its email limit).
        env.DB.prepare(`DELETE FROM deleted_form_hits WHERE form_id = ?1 AND EXISTS (SELECT 1 FROM forms WHERE id = ?1 AND deleted_at IS NULL)`).bind(formId),
      ]),
    );
  let name = await restoredName();
  let res;
  try {
    [res] = await attempt(name);
  } catch (e) {
    if (!(e instanceof AppError) || e.status !== 409) throw e;
    name = await restoredName();
    [res] = await attempt(name);
  }
  if (!res.meta.changes) {
    // Restored in another tab meanwhile (fine), over the plan limit after all, or the purge job got there first.
    const again = await env.DB.prepare(`SELECT name, deleted_at FROM forms WHERE id = ?1 AND owner_id = ?2`)
      .bind(formId, owner.id)
      .first<{ name: string; deleted_at: number | null }>();
    if (again && again.deleted_at === null) return done(again.name);
    if (again && again.deleted_at !== null && again.deleted_at > cutoff && limit !== null && (await liveForms()) >= limit) throw overLimit();
    throw new AppError(410, `The ${GRACE_PERIOD_DAYS} days to restore this form have passed.`);
  }
  await invalidateForm(env, row.access_key); // drops the "deleted" answer /submit had cached
  return done(name);
}

/** For the delete box: is a website still using this form? */
export async function formUsage(env: Env, ownerId: string, formId: string, now = Date.now()): Promise<FormUsage> {
  const r = await formRow(env, ownerId, formId);
  // Submission ids are time-ordered ULIDs, so "the last 30 days" is an id range on idx_submissions_form_inbox.
  const floor = idAt("sub", now - 30 * DAY_MS);
  const [recent, sources] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) AS n, MAX(created_at) AS last FROM submissions WHERE form_id = ?1 AND is_spam = 0 AND id >= ?2`).bind(formId, floor),
    env.DB.prepare(
      `SELECT site_url AS url, COUNT(*) AS n FROM submissions
        WHERE form_id = ?1 AND is_spam = 0 AND id >= ?2 AND site_url IS NOT NULL AND site_url <> ''
        GROUP BY site_url ORDER BY n DESC, site_url LIMIT 3`,
    ).bind(formId, floor),
  ]);
  return {
    last30Days: Number((recent.results[0] as { n: number } | undefined)?.n ?? 0),
    lastSubmissionAt: (recent.results[0] as { last: number | null } | undefined)?.last ?? r.last_submission_at,
    sources: (sources.results as { url: string; n: number }[]).map((s) => ({ url: s.url, count: s.n })),
    allowedDomains: parseAllowedDomains(r.allowed_domains) ?? [],
    website: r.website,
    stored: r.submission_count + r.spam_count,
  };
}
