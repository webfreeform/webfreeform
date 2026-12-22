import { z } from "zod";
import { API_SCOPES, EMAIL_TEMPLATES, SPAM_LEVELS, TEAM_ROLES } from "./features";
import { CONDITION_LIMITS, CONDITION_OPS, CUSTOM_TEMPLATE_MAX_BYTES, RECIPIENT_FREQUENCIES, RETENTION_OPTIONS } from "./types";

/**
 * Request schemas and pure validators for every setting of the feature-parity phase (shared groundwork, see
 * docs/plan/11-feature-parity.md). zod schemas check shape and lengths at the edge; the pure functions below
 * hold the security rules (SSRF URL acceptance, chat ids, autoresponder text), so every package and every test
 * uses the same code. Plan gates are checked where the value is saved (features.ts), not here.
 */

// ------------------------------------------------------------------------------------------------ form settings

export const AUTORESPONDER_LIMITS = { fromName: 80, subject: 150, intro: 1000 } as const;
export const INTRO_TEXT_MAX = 500;

const recipientIds = z.array(z.string().max(40)).max(50);

export const autoresponderSchema = z
  .object({
    enabled: z.boolean(),
    fromName: z.string().max(AUTORESPONDER_LIMITS.fromName).nullable(),
    subject: z.string().max(AUTORESPONDER_LIMITS.subject).nullable(),
    intro: z.string().max(AUTORESPONDER_LIMITS.intro).nullable(),
    replyTo: z.string().max(254).nullable(),
    dailyCap: z.number().int().min(1).max(100_000).nullable(),
  })
  .partial();

/**
 * Per-form spam rules (W1-B). Shape and hard caps only; src/server/spamRules.ts normalises each entry and checks
 * the plan's list size (features.spamRules.maxEntriesPerList) when the value is saved.
 */
export const SPAM_RULES_LIMITS = { listMax: 1000, entryMax: 254, wordMin: 2, wordMax: 100, minutesMin: 1, minutesMax: 1440, minutesDefault: 10, jsonBytes: 32_768 } as const;
const ruleList = z.array(z.string().max(SPAM_RULES_LIMITS.entryMax, "Keep each entry under 254 characters.")).max(SPAM_RULES_LIMITS.listMax, "That list is too long.");
export const spamRulesSchema = z
  .object({
    words: ruleList,
    emails: ruleList,
    domains: ruleList,
    blockedCountries: ruleList,
    allowedCountries: ruleList,
    duplicate: z
      .object({
        enabled: z.boolean(),
        minutes: z.number().int("Enter whole minutes.").min(SPAM_RULES_LIMITS.minutesMin, "Enter 1 to 1440 minutes.").max(SPAM_RULES_LIMITS.minutesMax, "Enter 1 to 1440 minutes."),
      })
      .partial()
      .strict(),
    aiCheck: z.boolean(),
  })
  .partial()
  .strict();
/** W1-D: condition and delivery mode per recipient (deeper checks in app/forms.ts checkRecipientRules). */
export const recipientRulesSchema = z
  .array(
    z.object({
      id: z.string().max(40),
      condition: z
        .object({
          field: z.string().max(CONDITION_LIMITS.field),
          op: z.enum(CONDITION_OPS),
          value: z.string().max(CONDITION_LIMITS.value).nullable(),
        })
        .nullable(),
      frequency: z.enum(RECIPIENT_FREQUENCIES),
    }),
  )
  .max(50);

/** PATCH /api/app/forms/:id/settings. Every key optional (SettingsPatch in types.ts). */
export const formSettingsSchema = z
  .object({
    name: z.string().max(120),
    website: z.string().max(2048).nullable(),
    recipientIds,
    defaultSubject: z.string().max(200).nullable(),
    fromName: z.string().max(80).nullable(),
    redirectUrl: z.string().max(2048).nullable(),
    honeypot: z.boolean(),
    spamFilter: z.boolean(),
    captchaProvider: z.enum(["none", "turnstile", "hcaptcha", "recaptcha"]),
    captchaSecret: z.string().max(500),
    clearCaptchaSecret: z.boolean(),
    allowedDomains: z.array(z.string().max(253)).max(20),
    allowServerSide: z.boolean(),
    recaptchaMinScore: z.number().min(0).max(1),
    retentionDays: z
      .number()
      .refine((n) => (RETENTION_OPTIONS as readonly number[]).includes(n), "Pick a retention period from the list.")
      .nullable(),
    keepForever: z.boolean(),
    ccIds: recipientIds,
    bccIds: recipientIds,
    replyTo: z.string().max(254).nullable(),
    introText: z.string().max(INTRO_TEXT_MAX).nullable(),
    emailTemplate: z.enum(EMAIL_TEMPLATES as [string, ...string[]]),
    emailGrouping: z.boolean(),
    showVisitorIp: z.boolean(),
    spamLevel: z.enum(SPAM_LEVELS as [string, ...string[]]),
    allowCcField: z.boolean(),
    allowWebhookField: z.boolean(),
    uploadsEnabled: z.boolean(),
    autoresponder: autoresponderSchema,
    spamRules: spamRulesSchema,
    recipientRules: recipientRulesSchema,
    digestHour: z.number().int().min(0).max(23),
    // Characters here; the 20 KB UTF-8 limit is checked in app/forms.ts.
    emailTemplateHtml: z.string().max(CUSTOM_TEMPLATE_MAX_BYTES).nullable(),
    emailShowEmpty: z.boolean(),
    emailContext: z.boolean(),
  })
  .partial();

/**
 * Autoresponder subject/intro: our fixed layout carries the owner's text to an address nobody verified, so it
 * must not carry links (T03). Rejects URLs, bare domains with a path, "www." hosts and HTML.
 * Returns an error message, or null when the text is acceptable.
 */
export function autoresponderTextProblem(text: string): string | null {
  if (/[<>]/.test(text)) return "Use plain text only, without < or >.";
  if (/\b(?:https?|ftp|mailto|javascript|data):/i.test(text)) return "Links are not allowed in autoresponder text.";
  if (/\bwww\./i.test(text)) return "Links are not allowed in autoresponder text.";
  // Submission values are never copied into mail to an unverified address (no relay), so a token would go out as-is.
  if (/\{field:/i.test(text)) return "Values from the submission can't be added to an autoresponse. Write the text in full.";
  if (/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}\/\S*/i.test(text)) return "Links are not allowed in autoresponder text.";
  return null;
}

/** `{field:name}` tokens used by the intro text and subject: name is 1-100 chars of the allowed field-name set. */
export const FIELD_TOKEN_RE = /\{field:([\p{L}\p{N} _\-.[\]]{1,100})\}/gu;

/** Replace {field:x} tokens with values (missing field = empty). The caller escapes the result for its output. */
export function fillFieldTokens(template: string, fields: Record<string, string>): string {
  return template.replace(FIELD_TOKEN_RE, (_, name: string) => (Object.hasOwn(fields, name) ? (fields[name] ?? "") : ""));
}

// ------------------------------------------------------------------------------------------------ outbound URLs (R-OUT-1)

export const OUTBOUND_URL_MAX = 2048;

/** Hostname suffixes that never receive our requests (R-OUT-1). Our own hostnames are added by the caller. */
const DENY_SUFFIXES = ["localhost", "local", "internal", "arpa", "home.arpa", "test", "invalid", "example", "onion", "lan", "intranet", "corp", "private"];

const IPV4_LIKE = /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i;

/**
 * Synchronous half of the SSRF guard (R-OUT-1): https only, port 443, no userinfo, no IP literals in any
 * notation, at least one dot, not in the denylist, not one of `ownHosts`. The DNS half (R-OUT-2, DoH lookup of
 * A/AAAA answers) is WP3's src/server/integrations/outbound.ts, run at save time and before every send.
 */
export function outboundUrlProblem(raw: string, ownHosts: readonly string[] = []): string | null {
  if (raw.length > OUTBOUND_URL_MAX) return "The URL is too long.";
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return "Enter a full URL starting with https://";
  }
  if (u.protocol !== "https:") return "Only https:// URLs are allowed.";
  if (u.port && u.port !== "443") return "Only the standard https port (443) is allowed.";
  if (u.username || u.password) return "URLs with a username or password are not allowed.";
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || host.includes(":")) return "IP addresses are not allowed. Use a hostname.";
  if (IPV4_LIKE.test(host)) return "IP addresses are not allowed. Use a hostname.";
  if (!host.includes(".")) return "Use a public hostname, such as hooks.example.com.";
  if (DENY_SUFFIXES.some((d) => host === d || host.endsWith(`.${d}`))) return "This hostname is not allowed.";
  const own = ownHosts.map((h) => h.toLowerCase()).filter(Boolean);
  if (own.some((h) => host === h || host.endsWith(`.${h}`))) return "Webhooks cannot point at this service.";
  return null;
}

/** Slack incoming webhook: https://hooks.slack.com/services/T.../B.../xxx only (T14). */
export const SLACK_WEBHOOK_RE = /^https:\/\/hooks\.slack\.com\/services\/[A-Z0-9]{6,15}\/[A-Z0-9]{6,15}\/[A-Za-z0-9]{16,40}$/;

/** Discord webhook: discord.com (or discordapp.com, normalised to discord.com) /api/webhooks/<id>/<token> (T14). */
export const DISCORD_WEBHOOK_RE = /^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d{15,22}\/[A-Za-z0-9_-]{30,100}$/;

export function normaliseDiscordUrl(url: string): string {
  return url.trim().replace(/^https:\/\/discordapp\.com\//, "https://discord.com/");
}

/** Telegram target typed by the owner: a numeric chat id (groups are negative) or a public @channel username. */
export const TELEGRAM_CHAT_RE = /^(?:-?\d{5,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;

/** Google spreadsheet id and sheet (tab) name. */
export const SPREADSHEET_ID_RE = /^[A-Za-z0-9_-]{20,100}$/;
export const SHEET_NAME_MAX = 100;

export const sheetsFormatSchema = z
  .object({
    layout: z.enum(["columns", "summary"]),
    timestamp: z.boolean(),
    submissionId: z.boolean(),
    formName: z.boolean(),
  })
  .partial()
  .strict();

export const integrationCreateSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("webhook"), name: z.string().max(80).optional(), url: z.string().max(OUTBOUND_URL_MAX) }),
  z.object({ type: z.literal("slack"), name: z.string().max(80).optional(), url: z.string().regex(SLACK_WEBHOOK_RE, "Paste a Slack incoming webhook URL (https://hooks.slack.com/services/...).") }),
  z.object({ type: z.literal("discord"), name: z.string().max(80).optional(), url: z.string().regex(DISCORD_WEBHOOK_RE, "Paste a Discord webhook URL (https://discord.com/api/webhooks/...).") }),
  z.object({ type: z.literal("telegram"), name: z.string().max(80).optional(), chat: z.string().regex(TELEGRAM_CHAT_RE, "Enter a chat id or an @channel name.").optional() }),
  z.object({
    type: z.literal("google_sheets"),
    name: z.string().max(80).optional(),
    spreadsheetId: z.string().regex(SPREADSHEET_ID_RE, "Pick a spreadsheet."),
    sheetName: z.string().min(1).max(SHEET_NAME_MAX).optional(),
    format: sheetsFormatSchema.optional(),
  }),
]);

export const sheetsCreateSchema = z.object({
  title: z.string().trim().min(1, "Give the spreadsheet a name.").max(100),
  format: sheetsFormatSchema.optional(),
});

/** Point a Sheets connection (new or working) at a spreadsheet the user picked in Google Drive. */
export const sheetsUseSchema = z.object({
  spreadsheetId: z.string().regex(SPREADSHEET_ID_RE, "Pick a spreadsheet."),
  format: sheetsFormatSchema.optional(),
});

export const integrationPatchSchema = z
  .object({
    enabled: z.boolean(),
    name: z.string().max(80).nullable(),
    url: z.string().max(OUTBOUND_URL_MAX),
    sheetName: z.string().min(1).max(SHEET_NAME_MAX),
    format: sheetsFormatSchema,
  })
  .partial();

export const telegramVerifySchema = z.object({
  chat: z.string().regex(TELEGRAM_CHAT_RE, "Enter a chat id or an @channel name."),
  code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code the bot sent."),
});

// ------------------------------------------------------------------------------------------------ API keys

export const apiKeyCreateSchema = z.object({
  name: z.string().trim().min(1, "Give the key a name.").max(60),
  scopes: z
    .array(z.enum(API_SCOPES as [string, ...string[]]))
    .min(1)
    .max(API_SCOPES.length)
    // Web3Forms rule: read is always included.
    .refine((s) => s.includes("submissions:read"), "Keys always include submissions:read."),
  formIds: z.array(z.string().regex(/^frm_[0-9A-Z]{26}$/)).max(100).nullable().optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});

/** Key format wff_live_<43 base62> + 6-char checksum (T44). */
export const API_KEY_RE = /^wff_live_[A-Za-z0-9]{43}[A-Za-z0-9]{6}$/;

// ------------------------------------------------------------------------------------------------ account

export function isValidTimezone(tz: string): boolean {
  if (tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const preferencesSchema = z
  .object({
    timezone: z.string().max(64).refine(isValidTimezone, "Pick a time zone from the list.").nullable(),
    monthlyReport: z.boolean(),
    quotaAlerts: z.boolean(),
  })
  .partial();

export const teamRoleSchema = z.enum(TEAM_ROLES as [string, ...string[]]);
export const teamPatchSchema = z.object({ workspaceName: z.string().trim().min(1).max(80) });
export const inviteSchema = z.object({ email: z.string().max(254), role: teamRoleSchema });
export const memberPatchSchema = z.object({ role: teamRoleSchema });

// ------------------------------------------------------------------------------------------------ uploads

/** Display name for a stored file (T32): no path, controls, bidi or quotes; max 120 chars; never used as an R2 key. */
export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069"<>|*?:]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const out = clean.replace(/^\.+/, "").slice(-120).trim();
  return out || "file";
}
