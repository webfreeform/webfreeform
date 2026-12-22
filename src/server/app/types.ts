/**
 * Dashboard API data shapes, shared by the Worker (src/server/app/**) and the SPA (packages/dashboard).
 * This file must stay free of runtime imports and Workers globals so the SPA's tsconfig can include it.
 */

import type {
  ApiScope,
  EmailTemplate,
  FeatureLimits,
  IntegrationType,
  RecipientDelivery,
  SpamLevel,
  TeamRole,
} from "./features";

export type { ApiScope, EmailTemplate, FeatureLimits, IntegrationType, RecipientDelivery, SpamLevel, TeamRole };

export interface ApiFail {
  ok: false;
  error: string;
  field?: string;
}

export interface MeData {
  /**
   * image: the Google profile picture (googleusercontent.com only), or null to show initials.
   * siteAdmin: runs this WebfreeForm instance (users.role = 'admin'), so the Users page is shown.
   */
  user: { id: string; email: string; name: string | null; image: string | null; createdAt: number; siteAdmin: boolean };
  /** Linked sign-in providers besides the magic link (e.g. "google"). */
  providers: string[];
  plan: {
    id: string;
    name: string;
    monthlySubmissions: number | null;
    recipientsPerForm: number;
    maxForms: number | null;
    defaultRetentionDays: number | null;
  };
  usage: { month: string; submissions: number; spam: number; emailsSent: number; uploadBytes: number };
  /** Plan gates for the parity features (src/server/app/features.ts). */
  features: FeatureLimits;
  /** Instance-level availability (secrets and bindings present). */
  availability: Availability;
  /** The workspace the dashboard is acting in, and the signed-in user's role there. */
  workspace: WorkspaceContext;
}

/**
 * What this instance can do right now, computed on the server from config (src/server/integrations/availability.ts).
 * false = show the card with "Coming soon" and disabled controls; the API refuses to enable it; delivery skips it.
 */
export interface Availability {
  uploads: boolean;
  integrations: Record<IntegrationType, boolean>;
}

export interface WorkspaceContext {
  ownerId: string;
  name: string;
  role: TeamRole;
  /** Other workspaces this user can switch to (team membership). */
  others: { ownerId: string; name: string; role: TeamRole }[];
}

export interface FormSummary {
  id: string;
  name: string;
  website: string | null;
  status: string;
  accessKey: string;
  submissionCount: number;
  spamCount: number;
  lastSubmissionAt: number | null;
  createdAt: number;
  recipientCount: number;
}

/** A form deleted less than 30 days ago: it can still be restored with the same access key. */
export interface DeletedFormSummary {
  id: string;
  name: string;
  website: string | null;
  deletedAt: number;
  /** After this moment the purge job removes the form for good. */
  restoreUntil: number;
  submissionCount: number;
  /** Submissions a site sent after the delete (they were turned away, not stored). null = none. */
  missed: { count: number; lastAt: number; from: string | null } | null;
}

export interface RestoreFormResult {
  id: string;
  name: string;
  accessKey: string;
  /** The old name was taken by a newer form, so the restored one got " (restored)" added. */
  renamed: boolean;
  /** Recipients who will get its emails. 0 means submissions are stored but nobody is emailed. */
  deliverableRecipients: number;
}

/** What the delete box shows, so nobody deletes a form a website still uses without knowing it. */
export interface FormUsage {
  /** Clean submissions in the last 30 days. */
  last30Days: number;
  lastSubmissionAt: number | null;
  /** Where those submissions came from (origin or page), busiest first, at most 3. */
  sources: { url: string; count: number }[];
  allowedDomains: string[];
  website: string | null;
  /** Stored submissions, spam included, that the purge job removes 30 days after a delete. */
  stored: number;
}

/** Where a form is used: a public website, our own dashboard's test button, or localhost and private networks. */
export type FormSiteKind = "site" | "dashboard" | "test";
/** Why /submit refused a site's last submission. */
export type SiteRefusal = "domain" | "paused" | "captcha";

/** One website that sent something to a form (src/server/formSites.ts). */
export interface FormSite {
  host: string;
  kind: FormSiteKind;
  /** new: a second website the owner hasn't looked at. blocked: not in the form's allowed domains. */
  state: "ok" | "new" | "blocked";
  /** Accepted submissions, spam left out. */
  messages: number;
  turnedAway: number;
  firstAt: number;
  lastAt: number;
  lastMessageAt: number | null;
  /** Set while the last thing that happened was a refusal. */
  refusal: SiteRefusal | null;
  reviewed: boolean;
}

export interface FormSitesData {
  sites: FormSite[];
  /** The form has allowed domains, so sites outside the list are turned away. */
  restricted: boolean;
}

/** A row of the site admin's Users page. */
export interface AdminUser {
  id: string;
  name: string | null;
  email: string;
  plan: string;
  createdAt: number;
  forms: number;
  messages: number;
  lastMessageAt: number | null;
  /**
   * live: a website got a message through. refused: a website tried, every submission was turned away.
   * testing: messages, but only from the dashboard, localhost, scripts or the API. none: nothing yet.
   */
  stage: "live" | "refused" | "testing" | "none";
  /** The websites behind "live" or "refused", busiest first. */
  sites: string[];
}

export interface DashboardData {
  stats: { thisMonth: number; total: number; spamBlocked: number; forms: number };
  forms: FormSummary[];
}

export type CaptchaProvider = "none" | "turnstile" | "hcaptcha" | "recaptcha";

export interface FormSettings {
  defaultSubject: string | null;
  fromName: string | null;
  redirectUrl: string | null;
  honeypot: boolean;
  spamFilter: boolean;
  captchaProvider: string;
  /** The secret itself is write-only and never returned. */
  captchaSecretSet: boolean;
  allowedDomains: string[];
  /** Accept posts without a browser Origin header (only matters when allowedDomains is set). */
  allowServerSide: boolean;
  /** reCAPTCHA v3 minimum score, 0..1. */
  recaptchaMinScore: number;
  retentionDays: number | null;
  /** Retention "never" (plan-gated: features.retention.forever). When true, retentionDays is ignored. */
  keepForever: boolean;
  /** Fixed Reply-To for notifications. null = the submitter's email. */
  replyTo: string | null;
  /** Line above the fields, with {field:name} tokens. Plain text. */
  introText: string | null;
  emailTemplate: EmailTemplate;
  /** One mail thread per form (In-Reply-To / References). */
  emailGrouping: boolean;
  /** Store the raw visitor IP and show it in the email and dashboard. Off by default (privacy, D9). */
  showVisitorIp: boolean;
  spamLevel: SpamLevel;
  /** Honour the `ccemail` field, for this owner's verified linked emails only. */
  allowCcField: boolean;
  /** Honour the `webhook` field, only when it exactly matches one of this form's webhook integrations. */
  allowWebhookField: boolean;
  /** Accept file fields (R2). */
  uploadsEnabled: boolean;
  autoresponder: AutoresponderSettings;
  /** Per-form block lists, duplicate filter and AI check (W1-B). */
  spamRules: SpamRules;
  /** W1-D: UTC hour (0-23) when daily digests for this form go out. */
  digestHour: number;
  /** W1-D: the "custom" template's HTML, as stored (already sanitised). null = none saved. */
  emailTemplateHtml: string | null;
  /** W1-E: list fields with an empty value in notification emails. Off by default (empty fields are hidden). */
  emailShowEmpty: boolean;
  /** W1-E: add a context block (site or page URL, referrer, UTM tags when known) under the fields. Off by default. */
  emailContext: boolean;
}

/**
 * Per-form spam rules. A match sends the submission to the Spam tab (never emailed, not counted).
 * Lists are normalised on save: lower case (countries upper case), trimmed, de-duplicated.
 */
export interface SpamRules {
  /** Words or short phrases, matched as whole words in any field value or the subject. */
  words: string[];
  /** Exact email addresses. */
  emails: string[];
  /** Email domains; each also blocks its subdomains. */
  domains: string[];
  /** ISO 3166-1 alpha-2 codes, e.g. "RU". */
  blockedCountries: string[];
  /** When not empty, only these countries are accepted. Unknown countries are always let through. */
  allowedCountries: string[];
  /** Same values again within `minutes` (1-1440) go to spam. */
  duplicate: { enabled: boolean; minutes: number };
  /** AI check (Jev via OpenRouter, or Workers AI) on submissions that passed every other check. On by default. */
  aiCheck: boolean;
}

export interface AutoresponderSettings {
  enabled: boolean;
  /** Display name only; the address is always ours. */
  fromName: string | null;
  subject: string | null;
  /** Plain text, no links (validated). Shown inside our fixed layout. */
  intro: string | null;
  /** Reply-To: one of the owner's verified linked emails, or null. */
  replyTo: string | null;
  /** null = the plan cap (features.autoresponder.dailyCapPerForm). */
  dailyCap: number | null;
}

export interface FormDetail {
  id: string;
  name: string;
  website: string | null;
  accessKey: string;
  status: string;
  statusReason: string | null;
  submissionCount: number;
  spamCount: number;
  lastSubmissionAt: number | null;
  createdAt: number;
  updatedAt: number;
  settings: FormSettings;
  recipients: {
    id: string;
    email: string;
    verified: boolean;
    unsubscribed: boolean;
    delivery: RecipientDelivery;
    /** W1-D: only submissions matching this get sent to the recipient. null = every submission. */
    condition: RecipientCondition | null;
    /** W1-D: one email per submission, or one daily digest. */
    frequency: RecipientFrequency;
  }[];
}

/** PATCH /api/app/forms/:id/settings: every key optional. */
export interface SettingsPatch {
  name?: string;
  website?: string | null;
  recipientIds?: string[];
  defaultSubject?: string | null;
  fromName?: string | null;
  redirectUrl?: string | null;
  honeypot?: boolean;
  spamFilter?: boolean;
  captchaProvider?: CaptchaProvider;
  captchaSecret?: string;
  clearCaptchaSecret?: boolean;
  allowedDomains?: string[];
  allowServerSide?: boolean;
  recaptchaMinScore?: number;
  retentionDays?: number | null;
  keepForever?: boolean;
  /** Subsets of the form's recipients (recipientIds, or the saved set). At least one recipient must stay "to". */
  ccIds?: string[];
  bccIds?: string[];
  replyTo?: string | null;
  introText?: string | null;
  emailTemplate?: EmailTemplate;
  emailGrouping?: boolean;
  showVisitorIp?: boolean;
  spamLevel?: SpamLevel;
  allowCcField?: boolean;
  allowWebhookField?: boolean;
  uploadsEnabled?: boolean;
  autoresponder?: Partial<AutoresponderSettings>;
  /** Keys left out keep their saved value. */
  spamRules?: Partial<Omit<SpamRules, "duplicate">> & { duplicate?: Partial<SpamRules["duplicate"]> };
  /** W1-D: condition and delivery mode per recipient. Ids must be recipients of the form (after recipientIds). */
  recipientRules?: RecipientRule[];
  digestHour?: number;
  /** W1-D: HTML for the "custom" template (sanitised on save). null or "" clears it. */
  emailTemplateHtml?: string | null;
  emailShowEmpty?: boolean;
  emailContext?: boolean;
}

// ------------------------------------------------------------------------------------------------ W1-D notification rules

/** Operators for a recipient condition. Comparisons ignore case and surrounding spaces. */
export const CONDITION_OPS = ["is", "is_not", "contains", "is_empty", "is_not_empty"] as const;
export type ConditionOp = (typeof CONDITION_OPS)[number];
/** Ops that compare against a value (the others ignore `value`). */
export const CONDITION_OPS_WITH_VALUE: readonly ConditionOp[] = ["is", "is_not", "contains"];
export const CONDITION_LIMITS = { field: 100, value: 200 } as const;

export interface RecipientCondition {
  /** Field name as posted by the form (matched exactly first, then ignoring case). */
  field: string;
  op: ConditionOp;
  /** null for is_empty / is_not_empty. */
  value: string | null;
}

export const RECIPIENT_FREQUENCIES = ["instant", "daily"] as const;
export type RecipientFrequency = (typeof RECIPIENT_FREQUENCIES)[number];

export interface RecipientRule {
  id: string;
  condition: RecipientCondition | null;
  frequency: RecipientFrequency;
}

/** Largest custom HTML template, in UTF-8 bytes. */
export const CUSTOM_TEMPLATE_MAX_BYTES = 20 * 1024;

export interface SubmissionListItem {
  id: string;
  createdAt: number;
  isSpam: boolean;
  spamReason: string | null;
  isRead: boolean;
  email: string | null;
  senderName: string | null;
  subject: string | null;
  preview: string;
  /** Ordered [field name, value] pairs, each value cut to 200 characters. Render as text only. */
  fields: [string, string][];
  /** W1-C inbox fields. */
  isStarred: boolean;
  archivedAt: number | null;
  leadStatus: LeadStatus | null;
  assigneeUserId: string | null;
  /** 'YYYY-MM-DD' or null. */
  followUpAt: string | null;
}

/** W1-C lead tracking. */
export type LeadStatus = "new" | "contacted" | "qualified" | "won" | "lost";
export const LEAD_STATUSES: readonly LeadStatus[] = ["new", "contacted", "qualified", "won", "lost"];

/** W1-C inbox view inside a folder: everything not archived, unread, starred, or the archive. */
export type InboxShow = "all" | "unread" | "starred" | "archived";

/** First-touch source of a submission (src/server/source.ts). */
export interface SubmissionSource {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  referrer?: string;
  referrer_host?: string;
}

export interface SubmissionNote {
  id: string;
  body: string;
  createdAt: number;
  /** null for a note whose author has left the workspace or was deleted. */
  authorUserId: string | null;
  authorName: string | null;
  /** The signed-in user may delete it (owner and admins: any note; members: their own). */
  canDelete: boolean;
}

/** GET /api/app/forms/:id/insights: the last 30 days, bucketed by the caller's time zone offset. */
export interface FormInsights {
  /** 30 entries, oldest first. date is 'YYYY-MM-DD' in the caller's time zone. */
  days: { date: string; clean: number; spam: number }[];
  /** Top 5 countries of clean submissions (CF-IPCountry codes). */
  countries: { country: string; count: number }[];
  /** Top 5 sources of clean submissions: utm_source, else the referrer host. */
  sources: { source: string; count: number }[];
  /** Clean submissions in the window with no UTM tag or referrer. */
  direct: number;
  totals: { clean: number; spam: number };
  /** True when the window held more rows than the cap and the counts cover the newest rows only. */
  capped: boolean;
}

export interface SubmissionPage {
  items: SubmissionListItem[];
  nextCursor: string | null;
  /** True when a search scanned its 2,000-row window without reaching the oldest row. */
  searchWindowExhausted: boolean;
}

export interface SubmissionDetail {
  id: string;
  createdAt: number;
  isSpam: boolean;
  spamReason: string | null;
  email: string | null;
  senderName: string | null;
  subject: string | null;
  siteUrl: string | null;
  userAgent: string | null;
  country: string | null;
  /** Raw IP, only when the form had "show visitor IP" on at the time. */
  ipAddress: string | null;
  /** Ordered [field name, value] pairs. Render as text only. */
  fields: [string, string][];
  attachments: AttachmentInfo[];
  /** W1-C inbox fields. */
  isStarred: boolean;
  archivedAt: number | null;
  leadStatus: LeadStatus | null;
  assigneeUserId: string | null;
  followUpAt: string | null;
  editedAt: number | null;
  source: SubmissionSource | null;
  /** Oldest first. Empty when notes are off for the plan. */
  notes: SubmissionNote[];
}

/** A stored upload. The download URL is short-lived and signed; never cache it. */
export interface AttachmentInfo {
  id: string;
  /** Sanitised display name (no path, controls or bidi characters, max 120 chars). */
  filename: string;
  fieldName: string | null;
  size: number;
  contentType: string;
  /** Archives and office files are stored but not scanned. */
  unscanned: boolean;
  downloadUrl: string;
}

export interface LinkedEmail {
  id: string;
  email: string;
  status: "verified" | "pending" | "unsubscribed" | "bounced";
  verifiedAt: number | null;
  verificationSentAt: number | null;
  createdAt: number;
  formCount: number;
  isAccountEmail: boolean;
}

/** One of the owner's forms, as seen from one linked email (the bulk "Forms" panel on the Emails page). */
export interface EmailFormUsage {
  id: string;
  name: string;
  website: string | null;
  /** This email is a recipient of the form. */
  linked: boolean;
  delivery: RecipientDelivery | null;
  /** The address opted out of this one form ("Stop receiving these"). */
  unsubscribed: boolean;
  recipientCount: number;
}

export interface EmailFormsData {
  forms: EmailFormUsage[];
  recipientsPerForm: number;
}

/** Why a bulk add/remove left a form alone: it is full, the email is its last To recipient, or it is gone. */
export type BulkSkipReason = "limit" | "last_recipient" | "not_found";

export interface BulkEmailFormsResult {
  added: string[];
  removed: string[];
  skipped: { id: string; name: string | null; reason: BulkSkipReason }[];
}

export interface LoginTokenInfo {
  email: string;
  isSignup: boolean;
  state: "valid" | "expired";
}

/** GET /api/app/config: public, used by the login screen. */
export interface AppConfig {
  googleEnabled: boolean;
  dev: boolean;
  availability: Availability;
}

export interface RecipientTokenInfo {
  email: string;
  ownerEmail: string;
  state: "valid" | "used" | "expired" | "confirmed";
}

export const RETENTION_OPTIONS = [7, 30, 90, 365, 1095] as const;

export const RETENTION_FOREVER = "never" as const;

// ------------------------------------------------------------------------------------------------ integrations

export type DeliveryStatus = "retrying" | "sent" | "failed" | "bounced" | "complained" | "skipped";

export interface IntegrationSummary {
  id: string;
  type: IntegrationType;
  name: string | null;
  enabled: boolean;
  /** Non-secret display data from integrations.config_public (host, channel, chat title, spreadsheet name). */
  display: Record<string, string>;
  /** Webhooks: a signing secret exists (the secret itself is shown once, on create or rotate). */
  signingSecretSet: boolean;
  failureCount: number;
  disabledReason: string | null;
  lastFailureAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface IntegrationsData {
  integrations: IntegrationSummary[];
  available: Availability["integrations"];
  maxPerForm: number;
}

/** Create body. `config` is type-specific and validated server side (src/server/app/validation.ts). */
export type IntegrationConfigInput =
  | { type: "webhook"; url: string }
  | { type: "slack"; url: string }
  | { type: "discord"; url: string }
  | { type: "telegram"; chat?: string }
  | { type: "google_sheets"; spreadsheetId: string; sheetName?: string; format?: Partial<SheetsFormatInput> };

/** Google Sheets row format (src/server/integrations/sheets.ts). */
export interface SheetsFormatInput {
  layout: "columns" | "summary";
  timestamp: boolean;
  submissionId: boolean;
  formName: boolean;
}

export interface IntegrationCreated {
  integration: IntegrationSummary;
  /** Webhooks only, shown once: HMAC-SHA256 key for the X-WebfreeForm-Signature header. */
  signingSecret?: string;
}

export interface DeliveryRecord {
  id: string;
  integrationId: string | null;
  submissionId: string | null;
  channel: string;
  /** Host or recipient only, never a secret URL. */
  target: string | null;
  status: DeliveryStatus;
  attempts: number;
  responseCode: number | null;
  /** At most 256 sanitised characters. */
  error: string | null;
  durationMs: number | null;
  nextRetryAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DeliveryPage {
  items: DeliveryRecord[];
  nextCursor: string | null;
}

export interface TelegramLinkStart {
  /** https://t.me/<bot>?start=<code> */
  deepLink: string;
  expiresAt: number;
}

export interface GoogleConnectStart {
  authUrl: string;
}

export interface GooglePickerConfig {
  accessToken: string;
  apiKey: string;
  appId: string;
}

// ------------------------------------------------------------------------------------------------ API keys

export interface ApiKeyInfo {
  id: string;
  name: string;
  /** Display prefix, e.g. "wff_live_AbC1". */
  prefix: string;
  scopes: ApiScope[];
  /** null = all forms of the workspace. */
  formIds: string[] | null;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
  createdAt: number;
}

export interface ApiKeyCreated {
  apiKey: ApiKeyInfo;
  /** The full key, shown once and never stored in clear. */
  key: string;
}

/** An app connected to the MCP server with OAuth (src/server/oauth). Shown under "Connected apps". */
export interface ConnectedApp {
  /** The grant id (an api_keys row of kind 'oauth'). */
  id: string;
  /** The name the app registered with. Chosen by the app, so never treated as trusted. */
  name: string;
  scopes: ApiScope[];
  lastUsedAt: number | null;
  createdAt: number;
}

/** The consent page (/connect?request=...): who is asking, where the browser goes back to, and what for. */
export interface ConnectRequestInfo {
  clientName: string;
  /** web = an https site (host shown); loopback = a program on this computer; app = a desktop app's own scheme. */
  redirect: { kind: "web" | "loopback" | "app"; host: string };
  requestedScopes: ApiScope[];
  /** Scopes the plan allows. */
  availableScopes: ApiScope[];
  /** The signed-in user's own workspace: connections always act there. */
  workspaceName: string;
  canApprove: boolean;
}

// ------------------------------------------------------------------------------------------------ account

export interface Preferences {
  timezone: string | null;
  monthlyReport: boolean;
  quotaAlerts: boolean;
}

export interface TeamMember {
  userId: string;
  email: string;
  name: string | null;
  role: TeamRole;
  joinedAt: number;
}

export interface TeamInvite {
  id: string;
  email: string;
  role: Exclude<TeamRole, "owner">;
  expiresAt: number;
  createdAt: number;
}

export interface TeamData {
  workspaceName: string;
  members: TeamMember[];
  invites: TeamInvite[];
  maxMembers: number;
}

/** Owner-visible suppression list: addresses we will not email for this account, and why. */
export interface SuppressionEntry {
  email: string;
  reason: "unsubscribed" | "bounced" | "complained" | "suppressed" | "autoresponder_blocked";
  formId: string | null;
  since: number;
}

// ------------------------------------------------------------------------------------------------ public /v1 API

/** GET /v1/forms item (Web3Forms-compatible names). */
export interface V1Form {
  form_id: string;
  form_name: string;
  created_at: string;
  total_count: number;
}

/** /v1 submission object (Web3Forms-compatible names). */
export interface V1Submission {
  id: string;
  form_id: string;
  submitted_at: string;
  /** null unless the form has "show visitor IP" on (D9). */
  ip_address: string | null;
  user_agent: string | null;
  site_url: string | null;
  fields: Record<string, string>;
  attachments: { id: string; filename: string; size: number; content_type: string; url: string }[];
  /** W1-C (additive). */
  starred: boolean;
  archived: boolean;
  lead_status: LeadStatus | null;
  /** First-touch UTM tags and referrer, or null. */
  source: SubmissionSource | null;
}

export type V1ErrorCode =
  | "bad_request"
  | "submission_rejected"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limit_exceeded"
  | "server_error";

export interface V1Error {
  error: { code: V1ErrorCode; message: string };
}

// ------------------------------------------------------------------------------------------------ billing (Dodo Payments)

export interface SubscriptionView {
  id: string;
  plan: "pro" | "agency";
  interval: "month" | "year";
  /** Dodo status: pending, active, past_due, on_hold, paused, cancelled, failed, expired. */
  status: string;
  /** Next billing date (ms), or when a cancelled plan ends. */
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
}

/** GET /api/app/billing */
export interface BillingState {
  /** Billing is set up and this account may buy (live mode, or a listed tester in test mode). */
  available: boolean;
  mode: "test" | "live" | null;
  prices: { plan: "pro" | "agency"; interval: "month" | "year"; cents: number }[];
  subscription: SubscriptionView | null;
}
