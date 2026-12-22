import { handle } from "@astrojs/cloudflare/handler";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { appApi } from "./server/app/router";
import { handleQueue } from "./server/consumer";
import { ensureDevMigrations } from "./server/devMigrate";
import { devSnapshot, seedDemo } from "./server/dev";
import { devLogin } from "./server/devLogin";
import { isDev, isProd, type Env, type Job } from "./server/env";
import {
  appRobotsTxt,
  applyBaseHeaders,
  canonicalSiteUrl,
  httpsRedirect,
  secureAppApiResponse,
  secureSiteResponse,
  analyticsId,
  secureSpaResponse,
} from "./server/headers";
import { retryRenewalsOfDeletedAccounts } from "./server/billing";
import { purgeDeletedData } from "./server/purge";
import { sendFinalNotices } from "./server/deletedForms";
import { runWatch } from "./server/watch";
import { purgeExpiredSubmissions } from "./server/retention";
import { handleSubmit } from "./server/submit";
import { autoresponderPublicRoutes } from "./server/autoresponder/routes";
import { integrationPublicRoutes } from "./server/integrations/routes";
import { googleSheetsAvailable } from "./server/integrations/availability";
import { runMonthlyReports } from "./server/reports";
import { scheduleDigests } from "./server/notifications/digest";
import { purgeExpiredUploads } from "./server/uploads";
import { uploadRoutes } from "./server/uploads/routes";
import { idAt } from "./server/ids";
import { v1Routes } from "./server/v1/routes";
import { mcpRoutes } from "./server/mcp/routes";
import { oauthHousekeeping } from "./server/oauth/core";
import { oauthRoutes } from "./server/oauth/routes";
import { newsletterRoutes } from "./server/newsletter";
import { unsubscribeConfirmPage, unsubscribePost } from "./server/unsubscribe";

const api = new Hono<{ Bindings: Env }>();

/** The submit endpoint's docs page, on the main site when its host is known. */
const submitDocsUrl = (env: Env) => `${env.SITE_HOST ? `https://${env.SITE_HOST}` : ""}/docs/reference/submit-api`;

// Public submit endpoint: any site may post to it; no cookies are ever involved.
api.use("/submit/*", cors({ origin: "*", allowMethods: ["POST", "OPTIONS"], exposeHeaders: ["Retry-After"], maxAge: 86400 }));
api.use("/submit", cors({ origin: "*", allowMethods: ["POST", "OPTIONS"], exposeHeaders: ["Retry-After"], maxAge: 86400 }));
api.post("/submit", handleSubmit);
api.post("/submit/:key", handleSubmit);
// Opening the endpoint in a browser (a crawler following the docs' example forms, or a form with no
// method="post") lands on the docs instead of a 404, which Search Console reported as an error.
api.get("/submit", (c) => c.redirect(submitDocsUrl(c.env), 302));
api.get("/submit/:key", (c) => c.redirect(submitDocsUrl(c.env), 302));

// One-click unsubscribe from notification emails (RFC 8058). Hono, not Astro: Astro's checkOrigin would reject
// the origin-less POST that mail providers send. GET only shows a confirm page; POST unsubscribes.
api.get("/u/:token", unsubscribeConfirmPage);
api.post("/u/:token", unsubscribePost);

// Feature-parity public routes (docs/plan/11-feature-parity.md). Each module is owned by one work package.
// CORS: uploads and /v1 accept any origin and never credentials (R-WEB-2). /v1 also allows Authorization.
api.use("/upload", cors({ origin: "*", allowMethods: ["GET", "POST", "OPTIONS"], maxAge: 86400 }));
api.use("/upload/*", cors({ origin: "*", allowMethods: ["GET", "POST", "OPTIONS"], maxAge: 86400 }));
api.use(
  "/v1/*",
  cors({ origin: "*", allowMethods: ["GET", "POST", "OPTIONS"], allowHeaders: ["Content-Type", "Accept", "Authorization"], exposeHeaders: ["Retry-After"], maxAge: 86400 }),
);
// MCP (W1-A): same keys and CORS rules as /v1, plus the headers MCP clients send. Stateless, so no session header.
api.use(
  "/mcp",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Accept", "Authorization", "Mcp-Session-Id", "MCP-Protocol-Version"],
    exposeHeaders: ["Retry-After", "WWW-Authenticate"],
    maxAge: 86400,
  }),
);
api.route("/", uploadRoutes); // WP2: /upload, /files/:token
api.route("/v1", v1Routes); // WP4
api.route("/mcp", mcpRoutes); // W1-A
// OAuth sign-in for MCP clients: discovery documents, client registration, authorize, token, revoke (own CORS).
api.route("/", oauthRoutes);
api.route("/", integrationPublicRoutes); // WP3: /hooks/telegram, /oauth/google/callback
api.route("/", autoresponderPublicRoutes); // WP1: /ar/:token
api.route("/", newsletterRoutes); // POST /newsletter/subscribe (MailCheap signup)

api.get("/health", (c) => c.json({ ok: true, app: c.env.APP_NAME, env: c.env.ENVIRONMENT }));

// Development-only helpers, never routed outside ENVIRONMENT=development.
api.use("/__dev/*", async (c, next) => (isDev(c.env) ? next() : c.notFound()));
api.post("/__dev/seed", async (c) => {
  await seedDemo(c.env);
  return c.json({ ok: true });
});
api.get("/__dev/snapshot", async (c) => c.json(await devSnapshot(c.env)));
// Run the retention purge now instead of waiting for the cron.
api.post("/__dev/purge", async (c) => c.json(await purgeExpiredSubmissions(c.env)));

api.onError((err, c) => {
  console.error("API error", err);
  return c.json({ success: false, message: "Something went wrong on our side. Please try again." }, 500);
});

/** Paths handled by Hono instead of Astro, on every host. */
const PUBLIC_API_PREFIXES = [
  "/submit", "/health", "/__dev/", "/u/", "/upload", "/files/", "/v1/", "/mcp", "/hooks/", "/oauth/", "/ar/", "/newsletter/",
  // MCP OAuth discovery (RFC 9728, RFC 8414), with and without the /mcp suffix.
  "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server",
];
/** Same-origin dashboard API (cookies). Only on the app host once APP_HOST is configured. */
const APP_API_PREFIX = "/api/";
/** Where the dashboard SPA build lives inside the static assets (see docs/runbooks/deploy.md). */
const SPA_INDEX = "/_app/";
/** A path that names a file (has an extension), other than an HTML page. Client-side routes never do. */
const APP_STATIC_FILE = /\/[^/]+\.(?!html?$)[a-z0-9]+$/i;

const matches = (pathname: string, p: string) => pathname === p || pathname.startsWith(p.endsWith("/") ? p : `${p}/`);
const isPublicApi = (pathname: string) => PUBLIC_API_PREFIXES.some((p) => matches(pathname, p));

/** The dashboard lane's Hono router (src/server/app/router.ts). Its routes carry full /api/... paths. */
const appApiFetch = (req: Request, env: Env, ctx: ExecutionContext) => appApi.fetch(req, env, ctx);

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    if (isDev(env)) await ensureDevMigrations(env);
    const url = new URL(req.url);
    const { pathname } = url;
    const host = url.hostname.toLowerCase();
    const prod = isProd(env);
    const dev = isDev(env);
    const apiOrigin = env.API_HOST ? `https://${env.API_HOST}` : null;

    // Backstop for the zone's "Always Use HTTPS": plain HTTP used to get a 200 copy of every page, and HSTS
    // sent over HTTP is ignored. Production only, so http://localhost and LAN dev keep working.
    const upgrade = httpsRedirect(req, url, prod);
    if (upgrade) return upgrade;

    // api.<domain>: public API only. Everything else goes to the main site.
    if (env.API_HOST && host === env.API_HOST) {
      // JSON for machines: keep it out of search results.
      if (isPublicApi(pathname)) return withBase(await api.fetch(req, env, ctx), prod, pathname, "noindex");
      if (env.SITE_HOST) return Response.redirect(`https://${env.SITE_HOST}${pathname}${url.search}`, 301);
    }

    // Development only: one-click sign-in from the owner's own LAN devices (see src/server/devLogin.ts).
    if (dev && pathname === "/api/dev-login") return devLogin(req, env);

    // Dashboard JSON API: same-origin only, never cached.
    if (matches(pathname, APP_API_PREFIX)) {
      if (env.APP_HOST && host !== env.APP_HOST) return withBase(Response.json({ success: false, message: "Not found" }, { status: 404 }), prod, pathname);
      return secureAppApiResponse(await appApiFetch(req, env, ctx), { prod, pathname });
    }

    if (isPublicApi(pathname)) return withBase(await api.fetch(req, env, ctx), prod, pathname);

    // app.<domain>: the dashboard SPA. Its built files under /_app/ are served as static assets before the
    // Worker runs; every other path is a client-side route and gets the SPA shell.
    if (env.APP_HOST && host === env.APP_HOST) {
      if (pathname === "/robots.txt") return withBase(appRobotsTxt(), prod, pathname);
      if (!env.ASSETS) return new Response("Dashboard assets are not deployed.", { status: 503 });
      // Files (favicon.ico, /_app/favicon.png, the manifest...) come from the static assets. runWorkerFirst sends
      // them here too, and answering them with the SPA shell left the tab without an icon.
      if (APP_STATIC_FILE.test(pathname)) return withBase(await env.ASSETS.fetch(req), prod, pathname);
      const shell = await env.ASSETS.fetch(new Request(new URL(SPA_INDEX, url), { headers: req.headers }));
      return secureSpaResponse(shell, { prod, dev, pathname, apiOrigin, googlePicker: googleSheetsAvailable(env) });
    }

    // Main site: one URL per page (docs/plan/05-website-and-seo.md §5.3). A permanent 301 so search engines
    // merge "/pricing/", "/pricing.html" and "//pricing" into "/pricing" (the static-asset layer would only
    // send a 307 for the slash, and serves the .html copies as 200).
    if (req.method === "GET" || req.method === "HEAD") {
      const to = canonicalSiteUrl(url);
      if (to) return withBase(Response.redirect(to, 301), prod, pathname);
    }

    return secureSiteResponse(await handle(req, env, ctx), {
      pathname,
      prod,
      dev,
      apiOrigin,
      analytics: !!analyticsId(env.GA_ID),
      origin: url.origin,
    });
  },
  async queue(batch: MessageBatch<Job>, env: Env) {
    if (isDev(env)) await ensureDevMigrations(env);
    await handleQueue(batch, env);
  },
  async scheduled(_controller: ScheduledController, env: Env) {
    if (isDev(env)) await ensureDevMigrations(env);
    const now = Date.now();
    // Each step on its own: one that fails is logged and tried again in 5 minutes, and never holds up the others.
    const step = async (name: string, run: () => Promise<object | void>, worthLogging: (r: Record<string, number>) => boolean = () => false) => {
      try {
        const r = (await run()) as Record<string, number> | undefined;
        if (r && worthLogging(r)) console.log(name, JSON.stringify(r)); // counts only, no ids
      } catch (err) {
        console.error(`cron: ${name} failed`, err instanceof Error ? err.message : String(err));
      }
    };
    // Expired tokens and log rows, once an hour: every reader checks the expiry itself, and some of these read a whole table.
    if (new Date(now).getUTCMinutes() < 5) {
      await step("housekeeping", () => dropExpiredRows(env, now));
      // MCP OAuth: finished requests, dead tokens, connections with no usable refresh token, never-used clients.
      await step("OAuth housekeeping", () => oauthHousekeeping(env, now));
    }
    // Retention: delete submissions past expires_at. Bounded (a few batches of 500 per 5-minute run) and idempotent.
    await step("retention purge", () => purgeExpiredSubmissions(env, now), (r) => !!(r.deleted || r.corrected));
    // Deleted accounts Dodo still charges, then the hard delete after the 30-day grace period. Bounded (25 accounts,
    // 50 forms and 2,000 child rows per run) and idempotent, so a partial run resumes on the next one.
    await step("renewals of deleted accounts", () => retryRenewalsOfDeletedAccounts(env), (r) => r.stopped > 0);
    await step("deleted data purge", () => purgeDeletedData(env, now), (r) => !!(r.users || r.forms || r.submissions));
    // Deleted forms a website still uses: one last email a few days before the purge (src/server/deletedForms.ts),
    // and once a day the check of the keys this site depends on (src/server/watch.ts).
    await step("deleted form final notices", () => sendFinalNotices(env, now), (r) => r.sent > 0);
    await step("watched form keys", () => runWatch(env, now), (r) => r.problems > 0);
    // Files of deleted submissions and abandoned uploads (src/server/uploads), then monthly reports (src/server/reports.ts).
    await step("upload purge", () => purgeExpiredUploads(env, now), (r) => r.deleted > 0);
    await step("monthly reports", () => runMonthlyReports(env, now), (r) => r.sent > 0);
    // W1-D daily digests: schedule today's due ones (bounded, one per recipient per day) and re-enqueue lost jobs.
    await step("daily digests", () => scheduleDigests(env, now), (r) => !!(r.scheduled || r.requeued));
  },
};

/**
 * Expired one-time tokens, sessions and log rows. Our email_tokens use epoch ms; Better Auth's tables store ISO text
 * dates, and ms in rate_limits.
 */
async function dropExpiredRows(env: Env, now: number) {
  const iso = new Date(now).toISOString();
  const idBefore = (prefix: string, days: number) => idAt(prefix, now - days * 86_400_000);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM email_tokens WHERE expires_at < ?1`).bind(now),
    env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?1`).bind(iso),
    env.DB.prepare(`DELETE FROM verifications WHERE expires_at < ?1`).bind(iso),
    env.DB.prepare(`DELETE FROM rate_limits WHERE last_request < ?1`).bind(now - 86_400_000),
    // The verification-email log only needs its longest window (30 days, src/server/recipients).
    env.DB.prepare(`DELETE FROM verification_sends WHERE id < ?1`).bind(idBefore("vs", 31)),
    // Feature-parity housekeeping: one-time setup codes, the autoresponder cap log (longest window 24 h),
    // finished invites, and delivery-log metadata after 90 days.
    env.DB.prepare(`DELETE FROM link_codes WHERE expires_at < ?1`).bind(now - 86_400_000),
    env.DB.prepare(`DELETE FROM autoresponder_sends WHERE id < ?1`).bind(idBefore("ars", 7)),
    env.DB.prepare(`DELETE FROM workspace_invites WHERE expires_at < ?1`).bind(now - 30 * 86_400_000),
    env.DB.prepare(`DELETE FROM deliveries WHERE id < ?1`).bind(idBefore("dlv", 90)),
    // W1-D: daily digest claims only matter for a few days (window carry-over is at most 3 days).
    env.DB.prepare(`DELETE FROM digest_runs WHERE created_at < ?1`).bind(now - 35 * 86_400_000),
    // Billing: Dodo retries a webhook for a few days at most, so a month of delivery ids is plenty for dedupe.
    env.DB.prepare(`DELETE FROM billing_events WHERE received_at < ?1`).bind(now - 31 * 86_400_000),
  ]);
}

function withBase(res: Response, prod: boolean, pathname: string, robots?: string): Response {
  if (res.status === 101) return res;
  const out = new Response(res.body, res);
  applyBaseHeaders(out.headers, { prod, pathname });
  if (robots) out.headers.set("X-Robots-Tag", robots);
  return out;
}
