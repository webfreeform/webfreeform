import { z } from "zod";
import type { ApiKeyAuth } from "../apikeys";
import { appOrigin } from "../auth/urls";
import { AppError } from "../app/errors";
import { createForm, duplicateForm, getFormDetail, setFormPaused, updateFormSettings, type SettingsInput } from "../app/forms";
import type { ApiScope } from "../app/features";
import type { FormDetail, LinkedEmail } from "../app/types";
import { integrationCreateSchema } from "../app/validation";
import type { Env } from "../env";
import { ADDRESS_STATUS_SQL, DELIVERABLE_SQL } from "../forms";
import { createUrlIntegration } from "../integrations/create";
import { listIntegrations, toSummary } from "../integrations/store";
import { addLinkedEmail, listLinkedEmails } from "../recipients";
import { FORM_NOTES, formCode, FRAMEWORKS, type Framework } from "./snippets";

/**
 * Form set-up tools: everything a coding agent needs to create a form, configure it and wire it into a site
 * without a person opening the dashboard. They call the same functions as the dashboard, so plan limits,
 * validation, unique names, verified-recipient rules and cache invalidation are identical.
 * Writes need forms:write. Deleting forms is left to the dashboard on purpose: it also deletes submissions.
 */

export interface FormToolContext {
  env: Env;
  key: ApiKeyAuth;
  req: Request;
  origin: string;
}

export interface FormTool {
  name: string;
  title: string;
  description: string;
  scope: ApiScope;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean | string>;
  args: z.ZodType;
  run(ctx: FormToolContext, args: never): Promise<Record<string, unknown>>;
}

const FORM_ID = { type: "string", description: "Form id, starting with frm_. Get it from list_forms or create_form.", pattern: "^frm_[0-9A-Z]{26}$" };
const formId = z.string().max(40);
/** "example.com/contact" → "https://example.com/contact", as the dashboard does; localhost stays http. */
const withScheme = (v: string | null | undefined) => {
  if (v === undefined || v === null) return v;
  const t = v.trim();
  if (!t || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return t;
  return /^(localhost|127\.0\.0\.1)([:/]|$)/i.test(t) ? `http://${t}` : `https://${t}`;
};
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const submitUrl = (ctx: FormToolContext) => `${ctx.origin}/submit`;
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** A key limited to some forms may only touch those. Ownership itself is checked by the dashboard functions. */
function assertKeyForm(key: ApiKeyAuth, id: string) {
  if (key.formIds !== null && !key.formIds.includes(id)) throw new AppError(404, "Form not found.");
}
function assertAllForms(key: ApiKeyAuth, what: string) {
  if (key.formIds !== null) throw new AppError(403, `This key is limited to some forms, so it can't ${what}. Use a key or connection for all forms.`);
}
/** What the assistant says to the user word for word after a verification email goes out: only a person can click the link. */
export const verifyMessage = (email: string) =>
  `WebfreeForm has sent you a verification email at ${email}. You have to verify it to receive emails.`;
const ASK_TO_VERIFY =
  "Show the user message_for_user, word for word, and wait until they say they've verified. Then check with list_recipient_emails that the status is verified before using the email.";

const owner = (key: ApiKeyAuth) => ({ id: key.ownerId, plan: key.plan });

async function ownerAccount(env: Env, id: string): Promise<{ id: string; email: string }> {
  const u = await env.DB.prepare(`SELECT id, email FROM users WHERE id = ?1`).bind(id).first<{ id: string; email: string }>();
  if (!u) throw new AppError(404, "Account not found.");
  return u;
}

/** Turn recipient emails into verified linked-address ids; explain how to fix anything that isn't verified yet. */
async function recipientIds(env: Env, ownerId: string, emails: string[]): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT a.id, lower(a.email) AS email, ${ADDRESS_STATUS_SQL} AS status FROM recipient_addresses a WHERE a.owner_id = ?1`,
  )
    .bind(ownerId)
    .all<{ id: string; email: string; status: LinkedEmail["status"] }>();
  const ids: string[] = [];
  for (const raw of emails) {
    const e = raw.trim().toLowerCase();
    const row = results.find((r) => r.email === e);
    if (!row) throw new AppError(400, `${raw} is not a linked email yet. Call add_recipient_email first, then ask the user to verify it.`, "recipient_emails");
    if (row.status === "bounced") throw new AppError(400, `Mail to ${raw} bounced, so it can't receive submissions. The user can send a new confirmation in the dashboard under Linked emails.`, "recipient_emails");
    if (row.status === "unsubscribed") throw new AppError(400, `${raw} has unsubscribed from WebfreeForm emails. The user can turn them back on in the dashboard under Linked emails.`, "recipient_emails");
    if (row.status === "pending") throw new AppError(400, `${raw} is not verified yet. Tell the user: "${verifyMessage(raw)}" Wait until they say they've verified, then try again.`, "recipient_emails");
    ids.push(row.id);
  }
  return ids;
}

/** The account email is linked and verified at sign-up: the default recipient for new forms. */
async function defaultRecipient(env: Env, ownerId: string): Promise<string[]> {
  const row = await env.DB.prepare(
    `SELECT a.id FROM recipient_addresses a JOIN users u ON u.id = a.owner_id
      WHERE a.owner_id = ?1 AND ${DELIVERABLE_SQL}
      ORDER BY lower(a.email) = lower(u.email) DESC, a.created_at LIMIT 1`,
  )
    .bind(ownerId)
    .first<{ id: string }>();
  if (!row) throw new AppError(400, "There is no verified email to send submissions to. Call add_recipient_email, then ask the user to verify it.", "recipient_emails");
  return [row.id];
}

function formView(ctx: FormToolContext, f: FormDetail) {
  const s = f.settings;
  return {
    form_id: f.id,
    name: f.name,
    website: f.website,
    status: f.status,
    access_key: f.accessKey,
    submit_url: submitUrl(ctx),
    submission_count: f.submissionCount,
    created_at: iso(f.createdAt),
    recipients: f.recipients.map((r) => ({ email: r.email, verified: r.status === "verified", status: r.status, delivery: r.delivery })),
    settings: {
      redirect_url: s.redirectUrl,
      allowed_domains: s.allowedDomains,
      default_subject: s.defaultSubject,
      from_name: s.fromName,
      reply_to: s.replyTo,
      honeypot: s.honeypot,
      spam_filter: s.spamFilter,
      spam_level: s.spamLevel,
      ai_spam_check: s.spamRules.aiCheck,
      captcha_provider: s.captchaProvider,
      captcha_secret_set: s.captchaSecretSet,
      autoresponder: { enabled: s.autoresponder.enabled, subject: s.autoresponder.subject },
    },
    dashboard_url: `${appOrigin(ctx.env, ctx.req)}/forms/${f.id}/setup`,
  };
}

async function viewOf(ctx: FormToolContext, id: string) {
  return formView(ctx, await getFormDetail(ctx.env, ctx.key.ownerId, id));
}

// ------------------------------------------------------------------------------------------------ args

const createArgs = z.object({
  name: z.string().max(120),
  website: z.string().max(2048).optional(),
  recipient_emails: z.array(z.string().max(254)).min(1).max(20).optional(),
});

const updateArgs = z.object({
  form_id: formId,
  name: z.string().max(120).optional(),
  website: z.string().max(2048).nullable().optional(),
  redirect_url: z.string().max(2048).nullable().optional(),
  allowed_domains: z.array(z.string().max(253)).max(20).optional(),
  default_subject: z.string().max(200).nullable().optional(),
  from_name: z.string().max(80).nullable().optional(),
  reply_to: z.string().max(254).nullable().optional(),
  recipient_emails: z.array(z.string().max(254)).min(1).max(20).optional(),
  honeypot: z.boolean().optional(),
  spam_filter: z.boolean().optional(),
  spam_level: z.enum(["basic", "strict"]).optional(),
  ai_spam_check: z.boolean().optional(),
  captcha_provider: z.enum(["none", "turnstile", "hcaptcha", "recaptcha"]).optional(),
  captcha_secret: z.string().max(500).optional(),
  autoresponder: z
    .object({
      enabled: z.boolean().optional(),
      subject: z.string().max(200).nullable().optional(),
      message: z.string().max(2000).nullable().optional(),
      from_name: z.string().max(80).nullable().optional(),
    })
    .optional(),
  paused: z.boolean().optional(),
});

const codeArgs = z.object({ form_id: formId, framework: z.enum(FRAMEWORKS).optional() });
const integrationArgs = z.object({
  form_id: formId,
  type: z.enum(["webhook", "slack", "discord"]),
  url: z.string().max(2048),
  name: z.string().max(80).optional(),
});

// ------------------------------------------------------------------------------------------------ tools

export const FORM_TOOLS: FormTool[] = [
  {
    name: "get_form",
    title: "Get a form",
    description:
      "Get one form's set-up: its access key, the submit URL, recipients and main settings (redirect, allowed domains, spam protection, captcha, autoresponder). Use get_form_code for code to put on a website.",
    scope: "forms:read",
    inputSchema: { type: "object", properties: { form_id: FORM_ID }, required: ["form_id"], additionalProperties: false },
    annotations: { title: "Get a form", ...read },
    args: z.object({ form_id: formId }),
    run: async (ctx: FormToolContext, a: { form_id: string }) => {
      assertKeyForm(ctx.key, a.form_id);
      return { data: await viewOf(ctx, a.form_id) };
    },
  },
  {
    name: "get_form_code",
    title: "Get form code",
    description:
      "Get ready-to-paste code for a form, with its access key filled in, for html, javascript, react, nextjs, astro, vue or svelte. Adapt the fields and styling to the site, keep access_key and the hidden botcheck spam trap, and read the notes for the field rules.",
    scope: "forms:read",
    inputSchema: {
      type: "object",
      properties: {
        form_id: FORM_ID,
        framework: { type: "string", enum: [...FRAMEWORKS], default: "html", description: "The site's framework. For anything else, use html or javascript and adapt it." },
      },
      required: ["form_id"],
      additionalProperties: false,
    },
    annotations: { title: "Get form code", ...read },
    args: codeArgs,
    run: async (ctx: FormToolContext, a: z.infer<typeof codeArgs>) => {
      assertKeyForm(ctx.key, a.form_id);
      const f = await getFormDetail(ctx.env, ctx.key.ownerId, a.form_id);
      const framework: Framework = a.framework ?? "html";
      return { data: { form_id: f.id, framework, submit_url: submitUrl(ctx), access_key: f.accessKey, ...formCode(framework, f.accessKey, submitUrl(ctx)), notes: FORM_NOTES } };
    },
  },
  {
    name: "create_form",
    title: "Create a form",
    description:
      "Create a new form and get its access key. Names must be unique in the account. Submissions are emailed to recipient_emails, which must be verified linked emails (see list_recipient_emails); leave it out to use the account's own email. Then call get_form_code to add the form to the site.",
    scope: "forms:write",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", maxLength: 120, description: 'A clear name, unique in the account, such as "Contact form (example.com)".' },
        website: { type: "string", maxLength: 2048, description: "The site or page the form will live on, such as example.com/contact. For reference only." },
        recipient_emails: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20, description: "Verified linked emails that get each submission. Defaults to the account email." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { title: "Create a form", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    args: createArgs,
    run: async (ctx: FormToolContext, a: z.infer<typeof createArgs>) => {
      assertAllForms(ctx.key, "create forms");
      const ids = a.recipient_emails ? await recipientIds(ctx.env, ctx.key.ownerId, a.recipient_emails) : await defaultRecipient(ctx.env, ctx.key.ownerId);
      const made = await createForm(ctx.env, owner(ctx.key), { name: a.name, website: withScheme(a.website), recipientIds: ids });
      return {
        data: await viewOf(ctx, made.id),
        next_steps: [
          "Call get_form_code with the site's framework and add the form to the site.",
          "Set allowed_domains with update_form once you know the production domain, so only that site can post to the form.",
          "Send a test submission from the site (or with create_submission) and check the inbox.",
        ],
      };
    },
  },
  {
    name: "update_form",
    title: "Update a form",
    description:
      "Change a form's settings. Only the fields you pass change. Covers name, website, redirect_url (where visitors go after a plain HTML post), allowed_domains (only these sites may post; localhost always works), email subject and sender name, reply_to, recipients, spam protection (honeypot, spam_filter, spam_level, ai_spam_check), captcha (provider plus its secret key), a simple autoresponder, and paused. Plan limits and validation are the same as in the dashboard.",
    scope: "forms:write",
    inputSchema: {
      type: "object",
      properties: {
        form_id: FORM_ID,
        name: { type: "string", maxLength: 120 },
        website: { type: ["string", "null"], maxLength: 2048 },
        redirect_url: { type: ["string", "null"], maxLength: 2048, description: "Full https URL of a thank-you page, or null for the default page." },
        allowed_domains: { type: "array", items: { type: "string" }, maxItems: 20, description: 'Domains allowed to post, such as ["example.com"]. www. is included; *.example.com allows every subdomain. [] allows any site.' },
        default_subject: { type: ["string", "null"], maxLength: 200, description: "Subject of notification emails." },
        from_name: { type: ["string", "null"], maxLength: 80, description: "Sender name on notification emails." },
        reply_to: { type: ["string", "null"], maxLength: 254, description: "Fixed Reply-To for notifications. null = the submitter's email." },
        recipient_emails: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20, description: "Replace the recipients. Each must be a verified linked email." },
        honeypot: { type: "boolean" },
        spam_filter: { type: "boolean" },
        spam_level: { type: "string", enum: ["basic", "strict"] },
        ai_spam_check: { type: "boolean", description: "The AI spam check (on by default)." },
        captcha_provider: { type: "string", enum: ["none", "turnstile", "hcaptcha", "recaptcha"], description: "The site also needs the provider's widget with its site key." },
        captcha_secret: { type: "string", maxLength: 500, description: "The provider's secret key. Write-only; never returned." },
        autoresponder: {
          type: "object",
          description: "Automatic reply to the submitter's email. Needs a captcha on the form first.",
          properties: {
            enabled: { type: "boolean" },
            subject: { type: ["string", "null"], maxLength: 200 },
            message: { type: ["string", "null"], maxLength: 2000, description: "Plain text, no links." },
            from_name: { type: ["string", "null"], maxLength: 80 },
          },
          additionalProperties: false,
        },
        paused: { type: "boolean", description: "true stops accepting submissions; false resumes." },
      },
      required: ["form_id"],
      additionalProperties: false,
    },
    annotations: { title: "Update a form", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    args: updateArgs,
    run: async (ctx: FormToolContext, a: z.infer<typeof updateArgs>) => {
      assertKeyForm(ctx.key, a.form_id);
      const input: SettingsInput = {};
      if (a.name !== undefined) input.name = a.name;
      if (a.website !== undefined) input.website = withScheme(a.website);
      if (a.redirect_url !== undefined) input.redirectUrl = a.redirect_url;
      if (a.allowed_domains !== undefined) input.allowedDomains = a.allowed_domains;
      if (a.default_subject !== undefined) input.defaultSubject = a.default_subject;
      if (a.from_name !== undefined) input.fromName = a.from_name;
      if (a.reply_to !== undefined) input.replyTo = a.reply_to;
      if (a.honeypot !== undefined) input.honeypot = a.honeypot;
      if (a.spam_filter !== undefined) input.spamFilter = a.spam_filter;
      if (a.spam_level !== undefined) input.spamLevel = a.spam_level;
      if (a.ai_spam_check !== undefined) input.spamRules = { aiCheck: a.ai_spam_check };
      if (a.captcha_provider !== undefined) input.captchaProvider = a.captcha_provider;
      if (a.captcha_secret !== undefined) input.captchaSecret = a.captcha_secret;
      if (a.recipient_emails !== undefined) input.recipientIds = await recipientIds(ctx.env, ctx.key.ownerId, a.recipient_emails);
      if (a.autoresponder) {
        const ar = a.autoresponder;
        input.autoresponder = {};
        if (ar.enabled !== undefined) input.autoresponder.enabled = ar.enabled;
        if (ar.subject !== undefined) input.autoresponder.subject = ar.subject;
        if (ar.message !== undefined) input.autoresponder.intro = ar.message;
        if (ar.from_name !== undefined) input.autoresponder.fromName = ar.from_name;
      }
      if (Object.keys(input).length > 0) await updateFormSettings(ctx.env, owner(ctx.key), a.form_id, input);
      if (a.paused !== undefined) await setFormPaused(ctx.env, ctx.key.ownerId, a.form_id, a.paused);
      return { data: await viewOf(ctx, a.form_id) };
    },
  },
  {
    name: "duplicate_form",
    title: "Duplicate a form",
    description: "Copy a form with its settings and recipients. The copy gets its own access key, no submissions and no integrations.",
    scope: "forms:write",
    inputSchema: { type: "object", properties: { form_id: FORM_ID }, required: ["form_id"], additionalProperties: false },
    annotations: { title: "Duplicate a form", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    args: z.object({ form_id: formId }),
    run: async (ctx: FormToolContext, a: { form_id: string }) => {
      assertAllForms(ctx.key, "create forms");
      const copy = await duplicateForm(ctx.env, owner(ctx.key), a.form_id);
      return { data: await viewOf(ctx, copy.id) };
    },
  },
  {
    name: "list_recipient_emails",
    title: "List recipient emails",
    description: "List the account's linked emails and whether each is verified. Only verified emails can receive submissions.",
    scope: "forms:read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "List recipient emails", ...read },
    args: z.object({}).passthrough(),
    run: async (ctx: FormToolContext) => {
      let emails = await listLinkedEmails(ctx.env, await ownerAccount(ctx.env, ctx.key.ownerId));
      if (ctx.key.formIds !== null) {
        // A key limited to some forms sees the addresses on those forms, not the whole account's.
        const { results } = await ctx.env.DB.prepare(
          `SELECT DISTINCT address_id AS id FROM form_recipients WHERE form_id IN (SELECT value FROM json_each(?1))`,
        )
          .bind(JSON.stringify(ctx.key.formIds))
          .all<{ id: string }>();
        const own = new Set(results.map((r) => r.id));
        emails = emails.filter((e) => own.has(e.id));
      }
      return { data: emails.map((e) => ({ email: e.email, status: e.status })) };
    },
  },
  {
    name: "add_recipient_email",
    title: "Add a recipient email",
    description:
      "Link a new email so forms can send submissions to it. WebfreeForm emails it a verification link, and only a person can click it. After calling this, show the user message_for_user word for word and wait until they say they've verified. Then check with list_recipient_emails before adding the email to a form.",
    scope: "forms:write",
    inputSchema: { type: "object", properties: { email: { type: "string", maxLength: 254 } }, required: ["email"], additionalProperties: false },
    annotations: { title: "Add a recipient email", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    args: z.object({ email: z.string().max(254) }),
    run: async (ctx: FormToolContext, a: { email: string }) => {
      assertAllForms(ctx.key, "add linked emails");
      await addLinkedEmail(ctx.env, appOrigin(ctx.env, ctx.req), await ownerAccount(ctx.env, ctx.key.ownerId), a.email);
      return { data: { email: a.email, status: "pending" }, message_for_user: verifyMessage(a.email), next_step: ASK_TO_VERIFY };
    },
  },
  {
    name: "list_integrations",
    title: "List integrations",
    description: "List a form's integrations (webhooks, Slack, Discord, Telegram, Google Sheets) and whether each is working.",
    scope: "forms:read",
    inputSchema: { type: "object", properties: { form_id: FORM_ID }, required: ["form_id"], additionalProperties: false },
    annotations: { title: "List integrations", ...read },
    args: z.object({ form_id: formId }),
    run: async (ctx: FormToolContext, a: { form_id: string }) => {
      assertKeyForm(ctx.key, a.form_id);
      await getFormDetail(ctx.env, ctx.key.ownerId, a.form_id); // ownership
      const rows = await listIntegrations(ctx.env, a.form_id);
      return {
        data: rows.map(toSummary).map((i) => ({
          id: i.id,
          type: i.type,
          name: i.name,
          enabled: i.enabled,
          target: i.display.host ?? i.display.channel ?? i.display.chat ?? i.display.title ?? null,
          failing: i.disabledReason ?? (i.failureCount > 0 ? `${i.failureCount} failed deliveries in a row` : null),
        })),
      };
    },
  },
  {
    name: "add_integration",
    title: "Add an integration",
    description:
      "Send a form's submissions to a webhook URL, a Slack incoming webhook or a Discord webhook. A webhook gets a signing secret, returned once here: store it where the receiving server can verify the X-WebfreeForm-Signature header. Telegram and Google Sheets need the dashboard.",
    scope: "forms:write",
    inputSchema: {
      type: "object",
      properties: {
        form_id: FORM_ID,
        type: { type: "string", enum: ["webhook", "slack", "discord"] },
        url: { type: "string", maxLength: 2048, description: "https URL. Slack: https://hooks.slack.com/services/... Discord: https://discord.com/api/webhooks/..." },
        name: { type: "string", maxLength: 80, description: "Optional label shown in the dashboard." },
      },
      required: ["form_id", "type", "url"],
      additionalProperties: false,
    },
    annotations: { title: "Add an integration", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    args: integrationArgs,
    run: async (ctx: FormToolContext, a: z.infer<typeof integrationArgs>) => {
      assertKeyForm(ctx.key, a.form_id);
      await getFormDetail(ctx.env, ctx.key.ownerId, a.form_id); // ownership
      const parsed = integrationCreateSchema.safeParse({ type: a.type, url: a.url, name: a.name });
      if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message ?? "Check the URL.", "url");
      const input = parsed.data as { type: "webhook" | "slack" | "discord"; url: string; name?: string };
      const { row, signingSecret } = await createUrlIntegration(ctx.env, ctx.key.plan, a.form_id, input);
      const s = toSummary(row);
      return { data: { id: s.id, type: s.type, name: s.name, enabled: s.enabled, ...(signingSecret ? { signing_secret: signingSecret } : {}) } };
    },
  },
];
