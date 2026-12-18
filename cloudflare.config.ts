import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

/**
 * One config, two modes (https://developers.cloudflare.com/cf/projects/cloudflare-config/#select-a-mode):
 * - `astro dev` evaluates it with mode "development": local simulations, fixed dev SECRET_KEY, no domains.
 * - `astro build` / `cf build` / `cf deploy` evaluate it with mode "production".
 *
 * Production values that differ per installation come from environment variables at build time, so a
 * self-hoster never edits this file. All are optional; see docs/runbooks/deploy.md.
 *   WFF_SITE_HOST   main site, e.g. webfreeform.com
 *   WFF_API_HOST    public API, e.g. api.webfreeform.com
 *   WFF_APP_HOST    dashboard SPA, e.g. app.webfreeform.com
 *   WFF_D1_ID       D1 database ID (else `cf deploy` provisions/looks up by name)
 *   WFF_KV_ID       KV namespace ID for CACHE (else provisioned)
 *   WFF_MAIL_FROM   From address on the onboarded sending domain
 *   WFF_GOOGLE_CLIENT_ID  Google OAuth client ID (public); the secret is the GOOGLE_CLIENT_SECRET Worker secret
 *   PUBLIC_GA_ID    Google Analytics 4 measurement ID (G-...) or Tag Manager container ID (GTM-...). Empty = no analytics, no consent banner
 *   WFF_UPLOADS_BUCKET  R2 bucket name for file uploads (default webfreeform-uploads; created by `cf deploy`)
 *   WFF_FILES_HOST  optional separate download hostname (user-content domain, D4). Empty = API host
 *   WFF_GOOGLE_SHEETS_ENABLED  "true" once Google approved the drive.file scope (default "false")
 *   WFF_GOOGLE_PICKER_API_KEY  Google Picker browser key (public, restricted to the app origin)
 *   WFF_GOOGLE_PROJECT_NUMBER  Google Cloud project number (Picker appId)
 *   WFF_TELEGRAM_BOT_USERNAME  bot username without "@"; the token is the TELEGRAM_BOT_TOKEN Worker secret
 *   WFF_CONTACT_ACCESS_KEY  access key of the site's own /contact form (webfreeform.com: built in, src/data/contactForm.mjs)
 *   WFF_WATCH_FORM_KEYS  form keys to check once a day, "key" or "label=key", comma separated (src/server/watch.ts)
 *   WFF_WATCH_ALERT_TO  email for the daily check's report. Empty = each form's owner (admins for keys with no owner)
 *   WFF_BUILD_OFFLINE  "true" leaves out the Workers AI binding, so the build (CI) and `pnpm dev` need no Cloudflare credentials
 *   CLOUDFLARE_ACCOUNT_ID is read by cf itself.
 */
const env = (name: string): string | undefined => {
  const v = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env[name];
  return v && v.trim() ? v.trim() : undefined;
};

const QUEUE = "wff-jobs";
const DLQ = "wff-jobs-dlq";

export default defineConfig(({ mode }) => {
  const production = mode === "production";

  if (!production) {
    // Development (and any other mode, e.g. vitest "test"): exactly what local dev has always used.
    return {
      worker: {
        name: "webfreeform",
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        entrypoint,
        triggers: [
          triggers.scheduled({ schedule: "*/5 * * * *" }),
          triggers.queue({ name: QUEUE, maxBatchSize: 25, maxRetries: 5 }),
        ],
        env: {
          DB: bindings.d1({ name: "webfreeform-db" }),
          CACHE: bindings.kv(),
          JOBS: bindings.queue({ name: QUEUE }),
          EMAIL: bindings.sendEmail(),
          // Generous local limits: they exist so the code path runs in dev, not to stop the owner testing.
          RL_SUBMIT_IP: bindings.rateLimit({ namespace: "1001", simple: { limit: 60, period: 60 } }),
          RL_SUBMIT_KEY: bindings.rateLimit({ namespace: "1002", simple: { limit: 300, period: 60 } }),
          RL_API_KEY: bindings.rateLimit({ namespace: "1003", simple: { limit: 200, period: 10 } }),
          RL_UPLOAD_IP: bindings.rateLimit({ namespace: "1004", simple: { limit: 120, period: 60 } }),
          // File uploads (local R2 simulation in .cloudflare/state).
          UPLOADS: bindings.r2({ name: "webfreeform-uploads" }),
          // Workers AI always runs on Cloudflare, also in dev (needs a signed-in cf); a failed call is ignored (fail open).
          // WFF_BUILD_OFFLINE=true leaves it out, so dev also starts without Cloudflare credentials.
          ...(env("WFF_BUILD_OFFLINE") === "true" ? {} : { AI: bindings.ai() }),
          ENVIRONMENT: bindings.text("development"),
          // Empty: auth code falls back to the request origin, and Google sign-in is off unless set in .dev.vars.
          APP_ORIGIN: bindings.text(""),
          SITE_ORIGIN: bindings.text(""),
          GOOGLE_CLIENT_ID: bindings.text(""),
          GOOGLE_CLIENT_SECRET: bindings.text(""),
          // Same switch as the build: run `PUBLIC_GA_ID=G-... pnpm dev` to try the consent banner locally.
          GA_ID: bindings.text(env("PUBLIC_GA_ID") ?? ""),
          APP_NAME: bindings.text("WebfreeForm"),
          MAIL_FROM: bindings.text("notifications@notify.webfreeform.com"),
          FILES_HOST: bindings.text(""),
          // Google Sheets and Telegram stay "Coming soon" in dev unless set in .dev.vars
          // (GOOGLE_SHEETS_ENABLED=true + Google client/Picker values; TELEGRAM_BOT_TOKEN/USERNAME/WEBHOOK_SECRET).
          GOOGLE_SHEETS_ENABLED: bindings.text(env("WFF_GOOGLE_SHEETS_ENABLED") ?? "false"),
          GOOGLE_PICKER_API_KEY: bindings.text(""),
          GOOGLE_PROJECT_NUMBER: bindings.text(""),
          TELEGRAM_BOT_USERNAME: bindings.text(""),
          // DEV ONLY. Production uses a secret binding (below).
          SECRET_KEY: bindings.text("dev-only-secret-key-change-me-0123456789abcdef"),
        },
      },
    };
  }

  const siteHost = env("WFF_SITE_HOST") ?? "webfreeform.com";
  const apiHost = env("WFF_API_HOST") ?? `api.${siteHost}`;
  const appHost = env("WFF_APP_HOST") ?? `app.${siteHost}`;
  const d1Id = env("WFF_D1_ID");
  const kvId = env("WFF_KV_ID");

  return {
    worker: {
      name: "webfreeform",
      compatibilityDate: "2026-12-01",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint,
      // Custom domains: Cloudflare creates the DNS records and certificates on deploy.
      // The zone (siteHost) must already be active in the same Cloudflare account.
      domains: [siteHost, apiHost, appHost],
      workersDev: false,
      // Run the Worker before static assets for documents, so prerendered pages (docs) and the dashboard shell
      // get the same security headers and CSP nonce as SSR pages. Hashed build assets skip the Worker.
      assets: { runWorkerFirst: ["/*", "!/_astro/*", "!/_app/assets/*"] },
      observability: { enabled: true, redactQueryString: true }, // query strings can carry tokens
      triggers: [
        triggers.scheduled({ schedule: "*/5 * * * *" }),
        triggers.queue({ name: QUEUE, maxBatchSize: 25, maxBatchTimeout: 2, maxRetries: 5, deadLetterQueue: DLQ }),
      ],
      env: {
        DB: bindings.d1(d1Id ? { id: d1Id } : { name: "webfreeform-db" }),
        CACHE: bindings.kv(kvId ? { id: kvId } : {}),
        JOBS: bindings.queue({ name: QUEUE }),
        EMAIL: bindings.sendEmail(),
        // Rate limiting namespaces are account-wide integers; keep them unique per account.
        RL_SUBMIT_IP: bindings.rateLimit({ namespace: "47101", simple: { limit: 20, period: 60 } }),
        // Per form: room for a launch-day rush (two a second); the per-IP limit and the monthly quota still apply.
        RL_SUBMIT_KEY: bindings.rateLimit({ namespace: "47102", simple: { limit: 120, period: 60 } }),
        // /v1: burst per API key (the hourly 1,000 is counted separately, src/server/v1).
        RL_API_KEY: bindings.rateLimit({ namespace: "47103", simple: { limit: 50, period: 10 } }),
        // GET /upload token issuance per hashed IP.
        RL_UPLOAD_IP: bindings.rateLimit({ namespace: "47104", simple: { limit: 20, period: 60 } }),
        // File uploads. Private bucket: never public, no r2.dev URL. `cf deploy` creates it by name.
        UPLOADS: bindings.r2({ name: env("WFF_UPLOADS_BUCKET") ?? "webfreeform-uploads" }),
        // Workers AI for the optional per-form AI spam check (src/server/spamRules.ts). Billed per use; capped per owner per day.
        // Workers AI only runs remotely, so building with it needs Cloudflare credentials. WFF_BUILD_OFFLINE=true leaves it
        // out (CI and contributors without an account); without the binding the AI check falls back to OpenRouter or is skipped.
        ...(env("WFF_BUILD_OFFLINE") === "true" ? {} : { AI: bindings.ai() }),
        ENVIRONMENT: bindings.text("production"),
        APP_NAME: bindings.text("WebfreeForm"),
        MAIL_FROM: bindings.text(env("WFF_MAIL_FROM") ?? `notifications@notify.${siteHost}`),
        SITE_HOST: bindings.text(siteHost),
        API_HOST: bindings.text(apiHost),
        APP_HOST: bindings.text(appHost),
        APP_ORIGIN: bindings.text(`https://${appHost}`),
        SITE_ORIGIN: bindings.text(`https://${siteHost}`),
        // The site's own contact form and the daily check of form keys (src/server/watch.ts). All optional.
        CONTACT_ACCESS_KEY: bindings.text(env("WFF_CONTACT_ACCESS_KEY") ?? ""),
        WATCH_FORM_KEYS: bindings.text(env("WFF_WATCH_FORM_KEYS") ?? ""),
        WATCH_ALERT_TO: bindings.text(env("WFF_WATCH_ALERT_TO") ?? ""),
        // Google OAuth client (Better Auth). The ID is public; the secret is a Worker secret.
        GOOGLE_CLIENT_ID: bindings.text(env("WFF_GOOGLE_CLIENT_ID") ?? ""),
        GOOGLE_CLIENT_SECRET: bindings.secret(),
        // Google Analytics 4 measurement ID (public). Same PUBLIC_GA_ID the Astro build reads for the consent banner.
        GA_ID: bindings.text(env("PUBLIC_GA_ID") ?? ""),
        FILES_HOST: bindings.text(env("WFF_FILES_HOST") ?? ""),
        // Google Sheets: off until Google approves the drive.file scope. The OAuth client is the one above.
        GOOGLE_SHEETS_ENABLED: bindings.text(env("WFF_GOOGLE_SHEETS_ENABLED") ?? "false"),
        GOOGLE_PICKER_API_KEY: bindings.text(env("WFF_GOOGLE_PICKER_API_KEY") ?? ""),
        GOOGLE_PROJECT_NUMBER: bindings.text(env("WFF_GOOGLE_PROJECT_NUMBER") ?? ""),
        // Telegram: the username is public; TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET are optional Worker
        // secrets (not declared, so a deploy does not require them). Telegram stays "Coming soon" until all three are set.
        TELEGRAM_BOT_USERNAME: bindings.text(env("WFF_TELEGRAM_BOT_USERNAME") ?? ""),
        // Set with: cf workers secrets update SECRET_KEY --worker webfreeform (32+ random bytes, base64).
        // Better Auth uses SECRET_KEY as its secret too (lane A wires it).
        SECRET_KEY: bindings.secret(),
        // Optional platform captcha secrets are plain Worker secrets too. They are not declared here so a
        // deploy does not require them; set them with `cf workers secrets update` when you enable a provider.
      },
    },
  };
});
