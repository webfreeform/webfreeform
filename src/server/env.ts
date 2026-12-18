import type { SourceMeta } from "./source";
/** Bindings declared in cloudflare.config.ts. */
export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  JOBS: Queue<Job>;
  EMAIL: { send(message: Record<string, unknown>): Promise<{ messageId?: string }> };
  /** Static assets of the build (added by the Astro adapter). Serves the dashboard SPA on the app host. */
  ASSETS?: Fetcher;
  ENVIRONMENT: string;
  APP_NAME: string;
  MAIL_FROM: string;
  /** 32+ random bytes. Encrypts stored secrets and signs links. Dev uses a fixed value; production uses a secret binding. */
  SECRET_KEY: string;
  /** Public hostnames. Empty in dev: every path is served on every host. */
  SITE_HOST?: string;
  APP_HOST?: string;
  API_HOST?: string;
  /** Full origins (scheme + host). Production: https://app.<domain> and https://<domain>. Empty in dev (use the request origin). */
  APP_ORIGIN?: string;
  SITE_ORIGIN?: string;
  /** Access key of the site's own contact form (WFF_CONTACT_ACCESS_KEY). Empty on webfreeform.com: src/data/contactForm.mjs has it. */
  CONTACT_ACCESS_KEY?: string;
  /** Form keys checked once a day (WFF_WATCH_FORM_KEYS): "key" or "label=key", comma or newline separated (src/server/watch.ts). */
  WATCH_FORM_KEYS?: string;
  /** Where the daily check reports problems (WFF_WATCH_ALERT_TO). Empty = each form's owner. */
  WATCH_ALERT_TO?: string;
  /** Google OAuth client for Better Auth. Empty strings in dev disable Google sign-in. Secret in production. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Google Analytics 4 measurement ID (public). Empty = analytics off. Same value the site build reads as PUBLIC_GA_ID. */
  GA_ID?: string;
  /** Rate limiters for /submit (Workers Rate Limiting binding). Optional so tests and odd setups still work. */
  RL_SUBMIT_IP?: RateLimiter;
  RL_SUBMIT_KEY?: RateLimiter;
  /** Platform captcha secrets, used when a form picks a provider but stores no secret of its own. */
  TURNSTILE_SECRET_KEY?: string;
  HCAPTCHA_SECRET_KEY?: string;
  RECAPTCHA_SECRET_KEY?: string;

  // ---- Feature-parity phase (docs/plan/11-feature-parity.md). All optional: missing = feature unavailable.
  /** R2 bucket for file uploads. Never public, no r2.dev URL. Missing = uploads unavailable. */
  UPLOADS?: R2Bucket;
  /** Rate limiter for /v1 (per API key, burst window). */
  RL_API_KEY?: RateLimiter;
  /** Rate limiter for GET /upload token issuance (per hashed IP). */
  RL_UPLOAD_IP?: RateLimiter;
  /** Optional separate hostname for downloads (D4 user-content domain). Empty = files are served from API_HOST. */
  FILES_HOST?: string;
  /** Telegram bot (instance secret). Telegram is available only when token, username and webhook secret are all set. */
  TELEGRAM_BOT_TOKEN?: string;
  /** Bot username without "@", for t.me deep links. */
  TELEGRAM_BOT_USERNAME?: string;
  /** Secret Telegram echoes in X-Telegram-Bot-Api-Secret-Token on webhook calls (setWebhook secret_token). */
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** "true" switches Google Sheets on (needs Google's approval of the drive.file scope first). */
  GOOGLE_SHEETS_ENABLED?: string;
  /** Google Picker browser API key (restricted to the app origin) and the Cloud project number (Picker appId). */
  GOOGLE_PICKER_API_KEY?: string;
  GOOGLE_PROJECT_NUMBER?: string;
  /** Workers AI, the AI spam check's fallback when OPENROUTER_API_KEY is not set. Neither set = the check is skipped. */
  AI?: WorkersAi;
  /**
   * OpenRouter key (Worker secret). When set, the AI spam check uses TypeSafe's Jev decision model through
   * OpenRouter instead of Workers AI: a yes/no answer with a probability, input tokens only.
   */
  OPENROUTER_API_KEY?: string;
  /** Jev model id override (default ~typesafe/jev-latest). */
  JEV_MODEL?: string;
  /**
   * Paid plans through Dodo Payments (Worker secrets, set by tools/dodo-setup.mjs). Billing is off unless all four
   * are set. DODO_MODE: "test" | "live". DODO_PRODUCTS: JSON {"pro_month": "pdt_...", ...} (src/server/billing/catalog.ts).
   */
  DODO_API_KEY?: string;
  DODO_WEBHOOK_SECRET?: string;
  DODO_MODE?: string;
  DODO_PRODUCTS?: string;
  /** Test mode only: comma-separated user ids allowed to buy (everyone else sees "Coming soon"). */
  BILLING_TESTERS?: string;
  /**
   * Newsletter signups go to Bipul's MailCheap list (src/server/newsletter.ts). Worker secret, "signups only" key.
   * Unset = the signup endpoint answers 503 and the forms show "Something went wrong".
   */
  MAILCHEAP_API_KEY?: string;
}

/** The part of the Workers AI binding we use (a narrow shape so tests can pass a stub). */
export interface WorkersAi {
  run(model: string, inputs: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

/** Runtime shape of a rate limiting binding. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Messages on the wff-jobs queue. */
export type Job =
  | { t: "ingest"; submission: PendingSubmission }
  | {
      t: "notify";
      submissionId: string;
      formId: string;
      addressId: string;
      origin?: string | null;
      /** WP1: owner's linked-email ids picked by the `ccemail` field (same list on every job of the submission). */
      ccField?: string[];
    }
  /** One integration delivery (webhook, Slack, Discord, Telegram, Google Sheets). Owner: src/server/integrations. */
  | { t: "deliver"; submissionId: string; formId: string; integrationId: string; deliveryId?: string; origin?: string | null }
  /** One autoresponse to the submitter. Owner: src/server/autoresponder. */
  | { t: "autorespond"; submissionId: string; formId: string; origin?: string | null }
  /** W1-D: one daily digest for one recipient of one form (`day` = UTC 'YYYY-MM-DD'). Owner: src/server/notifications. */
  | { t: "digest"; formId: string; addressId: string; day: string };

/** What a job handler tells the queue loop: finished (ack), or retry after this many seconds. */
export type JobOutcome = "done" | { retryAfterSeconds: number };

/** A submission accepted by /submit, waiting for the consumer to store it. */
export interface PendingSubmission {
  id: string;
  formId: string;
  ownerId: string;
  createdAt: number;
  isSpam: boolean;
  spamReason: string | null;
  email: string | null;
  senderName: string | null;
  subject: string | null;
  fromName: string | null;
  replyTo: string | null;
  siteUrl: string | null;
  ipHash: string | null;
  userAgent: string | null;
  country: string | null;
  fields: Record<string, string>;
  /** Raw IP, only when the form has show_visitor_ip on (D9). */
  ipAddress?: string | null;
  /** Raw `ccemail` value, only when the form allows it. The consumer keeps only this owner's verified addresses. */
  ccRequested?: string | null;
  /** Raw `webhook` value, only when the form allows it. Used only if it exactly matches a registered webhook. */
  webhookRequested?: string | null;
  /** upl_ ids uploaded with this submission (direct multipart or the `attachment` field of the client uploader). */
  uploadIds?: string[];
  /** Where it came from: 'form' (/submit, the default) or 'api' (POST /v1/submissions). Stored as submissions.source. */
  source?: "form" | "api";
  /** W1-C: first-touch UTM tags and referrer (src/server/source.ts). Stored as submissions.source_meta. */
  sourceMeta?: SourceMeta | null;
  /** The form has a captcha but its provider could not be reached, so the token was accepted unchecked. No autoresponse then. */
  captchaUnverified?: boolean;
  /**
   * Dev only: the origin the form was posted to, for links in emails when no public host is configured
   * (see emailLinkOrigin in unsubscribe.ts). Not stored. Production uses API_HOST / SITE_ORIGIN instead.
   */
  linkOrigin?: string | null;
}

export const isDev = (env: Pick<Env, "ENVIRONMENT">) => env.ENVIRONMENT === "development";
export const isProd = (env: Pick<Env, "ENVIRONMENT">) => env.ENVIRONMENT === "production";
