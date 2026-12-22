/**
 * Security headers for HTML documents served by the Worker (Astro pages and the dashboard SPA shell).
 *
 * Astro pages: CSP with a per-request nonce. The Worker adds the nonce to every inline <script> that
 * Astro rendered (HTMLRewriter, streaming), so Astro's inline module scripts keep working while inline
 * event handlers (onclick=...), javascript: URLs and scripts from other origins stay blocked.
 * Captcha widget hosts are allowed only on pages that may embed a widget.
 *
 * Dashboard SPA: a fixed strict CSP (script-src 'self'); it ships no inline scripts.
 */

export const CAPTCHA_SCRIPT_HOSTS = [
  "https://challenges.cloudflare.com",
  "https://js.hcaptcha.com",
  "https://*.hcaptcha.com",
  "https://www.google.com/recaptcha/",
  "https://www.gstatic.com/recaptcha/",
];
export const CAPTCHA_FRAME_HOSTS = [
  "https://challenges.cloudflare.com",
  "https://*.hcaptcha.com",
  "https://www.google.com/recaptcha/",
  "https://recaptcha.google.com/recaptcha/",
];
export const CAPTCHA_CONNECT_HOSTS = ["https://*.hcaptcha.com", "https://challenges.cloudflare.com"];

/**
 * Google Analytics 4 (owner, 13 Dec 2026). Only allowed when a measurement ID is configured, and the site loads gtag
 * only after a visitor accepts analytics cookies (src/components/site/Consent.astro).
 */
/**
 * Cloudflare Web Analytics (cookieless). Cloudflare injects its beacon into site pages; without these hosts the CSP
 * blocks the beacon's report, so visits went uncounted. Site pages only: the dashboard CSP keeps it out.
 */
export const CF_ANALYTICS_SCRIPT_HOSTS = ["https://static.cloudflareinsights.com"];
export const CF_ANALYTICS_CONNECT_HOSTS = ["https://cloudflareinsights.com"];
export const ANALYTICS_SCRIPT_HOSTS = ["https://www.googletagmanager.com"];
export const ANALYTICS_CONNECT_HOSTS = ["https://*.google-analytics.com", "https://*.analytics.google.com", "https://www.googletagmanager.com"];
/** A GA4 measurement ID ("G-…") or a Tag Manager container ID ("GTM-…"), or null. Anything else is ignored, so config can't inject markup. */
export const analyticsId = (v: string | undefined | null): string | null => {
  const id = (v ?? "").trim();
  return /^(G|GTM)-[A-Z0-9]{4,20}$/.test(id) ? id : null;
};

/** Paths that must never be framed and get stricter referrer handling. */
export const isSensitivePath = (pathname: string) => /^\/(app|auth|login|signup|r|u|connect|oauth)(\/|$)/.test(pathname);

export interface CspOptions {
  nonce: string;
  dev: boolean;
  /** Extra origins pages may POST forms to or fetch from (the public API host). */
  apiOrigin?: string | null;
  frameAncestorsNone: boolean;
  /** Google Analytics is configured: allow gtag and its collection endpoints. */
  analytics?: boolean;
}

/** CSP for Astro-rendered pages. */
export function siteCsp(o: CspOptions): string {
  const api = o.apiOrigin ? [o.apiOrigin] : [];
  const gaScript = o.analytics ? ANALYTICS_SCRIPT_HOSTS : [];
  const gaConnect = o.analytics ? ANALYTICS_CONNECT_HOSTS : [];
  const directives: string[] = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${o.nonce}' ${[...CAPTCHA_SCRIPT_HOSTS, ...CF_ANALYTICS_SCRIPT_HOSTS, ...gaScript].join(" ")}`,
    // Inline styles are allowed: Tailwind output is external, but components and Vite (dev) use style attributes/elements.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    // Dev: Vite's HMR client talks over a websocket on the same host.
    `connect-src 'self' ${[...api, ...CAPTCHA_CONNECT_HOSTS, ...CF_ANALYTICS_CONNECT_HOSTS, ...gaConnect, ...(o.dev ? ["ws:", "wss:"] : [])].join(" ")}`,
    `frame-src ${CAPTCHA_FRAME_HOSTS.join(" ")}`,
    // The demo and docs pages post to /submit, which may live on the api host.
    `form-action 'self' ${api.join(" ")}`.trim(),
    `frame-ancestors ${o.frameAncestorsNone ? "'none'" : "'self'"}`,
    "base-uri 'self'",
    "object-src 'none'",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
  ];
  if (!o.dev) directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}

/**
 * Google Picker (Sheets integration): the Picker loads gapi from apis.google.com, renders in a docs.google.com
 * frame and talks to the Drive API. Added to the dashboard CSP only when Google Sheets is available on this
 * instance (src/server/integrations/availability.ts), never to the site CSP.
 */
export const GOOGLE_PICKER_SCRIPT_HOSTS = ["https://apis.google.com"];
export const GOOGLE_PICKER_FRAME_HOSTS = ["https://docs.google.com", "https://drive.google.com"];
export const GOOGLE_PICKER_CONNECT_HOSTS = ["https://www.googleapis.com", "https://content.googleapis.com"];

/**
 * CSP for the dashboard SPA shell (Vite build: external scripts only).
 * Google sign-in is a top-level navigation (not governed by CSP). form-action also lists Google because
 * browsers apply form-action to the redirect chain after a form POST that ends at accounts.google.com.
 */
export function spaCsp(o: { dev: boolean; apiOrigin?: string | null; googlePicker?: boolean }): string {
  const picker = !!o.googlePicker;
  const connect = [...(o.apiOrigin ? [o.apiOrigin] : []), ...(picker ? GOOGLE_PICKER_CONNECT_HOSTS : [])];
  const directives = [
    "default-src 'self'",
    `script-src 'self'${picker ? ` ${GOOGLE_PICKER_SCRIPT_HOSTS.join(" ")}` : ""}`,
    "style-src 'self' 'unsafe-inline'",
    // Google profile pictures (account menu); the Picker also shows file thumbnails from Google hosts.
    `img-src 'self' data: https://*.googleusercontent.com${picker ? " https://ssl.gstatic.com https://www.gstatic.com" : ""}`,
    "font-src 'self' data:",
    // The Setup tab's "Send test submission" posts to the public submit endpoint on the API host.
    `connect-src 'self'${connect.length ? ` ${connect.join(" ")}` : ""}`,
    ...(picker ? [`frame-src ${GOOGLE_PICKER_FRAME_HOSTS.join(" ")}`] : []),
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self' https://accounts.google.com",
    "object-src 'none'",
  ];
  if (!o.dev) directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}

/** Headers for every response the Worker produces (HTML or not). */
export function applyBaseHeaders(h: Headers, o: { prod: boolean; pathname: string }) {
  h.set("X-Content-Type-Options", "nosniff");
  if (!h.has("Referrer-Policy")) {
    h.set("Referrer-Policy", isSensitivePath(o.pathname) ? "no-referrer" : "strict-origin-when-cross-origin");
  }
  h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  if (o.prod) h.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
}

export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, "");
}

const isHtml = (res: Response) => (res.headers.get("content-type") ?? "").toLowerCase().includes("text/html");

/** Wrap an Astro response: base headers always; CSP + nonce injection for HTML. */
export function secureSiteResponse(
  res: Response,
  o: { pathname: string; prod: boolean; dev: boolean; apiOrigin?: string | null; analytics?: boolean; origin?: string },
): Response {
  if (res.status === 101 || res.webSocket) return res; // websocket upgrades pass through untouched
  // Responses from fetch() may have immutable headers; copy them.
  const out = new Response(res.body, res);
  applyBaseHeaders(out.headers, o);
  if (!isHtml(res)) {
    if (res.ok) {
      if (isNoindexSiteFile(o.pathname)) out.headers.set("X-Robots-Tag", "noindex");
      const page = markdownCanonicalPath(o.pathname);
      if (page && o.origin) out.headers.set("Link", `<${o.origin}${page}>; rel="canonical"`);
    }
    // Unhashed public images/icons run through the Worker (runWorkerFirst), and the asset layer marks them
    // max-age=0, so browsers revalidated them on every page view. A day fresh plus a week of SWR is safe for
    // files that rarely change; an endpoint's own deliberate Cache-Control (no-store etc.) is left alone.
    const cc = out.headers.get("Cache-Control");
    if (!o.dev && (res.ok || res.status === 304) && isCacheablePublicFile(o.pathname) && (!cc || /max-age=0\b/.test(cc))) {
      out.headers.set("Cache-Control", PUBLIC_FILE_CACHE);
    }
    return out;
  }

  const sensitive = isSensitivePath(o.pathname);
  if (sensitive) {
    out.headers.set("X-Frame-Options", "DENY");
    out.headers.set("Cross-Origin-Opener-Policy", "same-origin");
    if (!out.headers.has("Cache-Control")) out.headers.set("Cache-Control", "no-store");
  } else {
    out.headers.set("X-Frame-Options", "SAMEORIGIN");
  }
  // Astro may already have set a CSP (e.g. its own meta/header support). Keep it if so.
  if (out.headers.has("Content-Security-Policy")) return out;

  const nonce = newNonce();
  out.headers.set(
    "Content-Security-Policy",
    siteCsp({ nonce, dev: o.dev, apiOrigin: o.apiOrigin, frameAncestorsNone: sensitive, analytics: o.analytics }),
  );
  if (!out.body) return out;
  return new HTMLRewriter()
    .on("script", {
      element(el) {
        // Only executable scripts need the nonce; data blocks (JSON-LD) are not run by the browser.
        if (!el.hasAttribute("nonce")) el.setAttribute("nonce", nonce);
      },
    })
    .transform(out);
}

/** Headers for the dashboard SPA shell (index.html served for every client-side route). */
export function secureSpaResponse(
  res: Response,
  o: { prod: boolean; dev: boolean; pathname: string; apiOrigin?: string | null; googlePicker?: boolean },
): Response {
  const out = new Response(res.body, res);
  applyBaseHeaders(out.headers, o);
  out.headers.set("Content-Security-Policy", spaCsp(o));
  out.headers.set("X-Frame-Options", "DENY");
  out.headers.set("Cross-Origin-Opener-Policy", "same-origin");
  out.headers.set("Cache-Control", "no-cache");
  // The dashboard is private UI. The shell also has a robots meta, but the header covers every route and
  // non-HTML crawlers too.
  out.headers.set("X-Robots-Tag", "noindex, nofollow");
  return out;
}

/** robots.txt for the app host. Crawling stays allowed so crawlers can see the noindex header and meta. */
export function appRobotsTxt(): Response {
  return new Response("User-agent: *\nAllow: /\n", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

/** Headers for same-origin dashboard JSON (/api/app, /api/auth): never cached, never CORS. */
export function secureAppApiResponse(res: Response, o: { prod: boolean; pathname: string }): Response {
  const out = new Response(res.body, res);
  applyBaseHeaders(out.headers, o);
  out.headers.set("Cache-Control", "no-store");
  for (const k of [...out.headers.keys()]) if (k.toLowerCase().startsWith("access-control-")) out.headers.delete(k);
  return out;
}

export const PUBLIC_FILE_CACHE = "public, max-age=86400, stale-while-revalidate=604800";

/**
 * RSS feeds and the llms.txt files. Feed readers and AI agents still fetch them, but they aren't pages, so Search
 * Console lists them as intended noindex instead of "Crawled - currently not indexed".
 */
export const isNoindexSiteFile = (pathname: string) => /(^|\/)rss\.xml$|^\/llms(-full)?\.txt$/i.test(pathname);

/** The HTML page a docs Markdown copy (/docs/x.md) stands for, sent as its canonical; null for other paths. */
export const markdownCanonicalPath = (pathname: string) => (/^\/docs\/.+\.md$/.test(pathname) ? pathname.slice(0, -3) : null);

/** Unhashed public images, icons and the web manifest. /_astro/* is hashed and already immutable. */
export const isCacheablePublicFile = (pathname: string) =>
  !pathname.startsWith("/_astro/") && /\.(png|jpe?g|webp|avif|svg|ico|webmanifest)$/i.test(pathname);

/**
 * Production backstop for "Always Use HTTPS": the plain-HTTP URL to upgrade, or null. 301 for GET/HEAD; 308
 * for anything else so a form POST to http://api.../submit keeps its method and body instead of turning into a GET.
 */
export function httpsRedirect(req: Request, url: URL, prod: boolean): Response | null {
  if (!prod || url.protocol !== "http:") return null;
  const to = new URL(url);
  to.protocol = "https:";
  return Response.redirect(to.toString(), req.method === "GET" || req.method === "HEAD" ? 301 : 308);
}

/**
 * The canonical form of a main-site URL, or null when it already is canonical. One URL per page
 * (docs/plan/05-website-and-seo.md §5.3): no repeated slashes, no .html or /index.html, no trailing slash,
 * and /sitemap.xml points at the sitemap index. The query string is kept. Build and dev-server paths
 * (/_astro, /_app, /_image, Vite's /@...) are never touched.
 */
export function canonicalSiteUrl(url: URL): string | null {
  const { pathname } = url;
  if (/^\/+[_@]/.test(pathname)) return null;
  let path = pathname.replace(/\/{2,}/g, "/");
  if (path === "/sitemap.xml") path = "/sitemap-index.xml";
  path = path.replace(/\/index\.html$/i, "/").replace(/\.html$/i, "");
  path = path.replace(/\/+$/, "") || "/";
  if (path === pathname) return null;
  const to = new URL(url);
  to.pathname = path;
  return to.toString();
}
