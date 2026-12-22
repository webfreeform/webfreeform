import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  appRobotsTxt,
  canonicalSiteUrl,
  httpsRedirect,
  isCacheablePublicFile,
  PUBLIC_FILE_CACHE,
  secureSiteResponse,
  secureSpaResponse,
} from "../../src/server/headers";

const canon = (u: string) => canonicalSiteUrl(new URL(u));

describe("https backstop", () => {
  const get = (u: string, method = "GET") => httpsRedirect(new Request(u, { method }), new URL(u), true);
  it("301s plain HTTP to https in production, keeping path and query", () => {
    const res = get("http://webfreeform.com/pricing?a=1");
    expect(res?.status).toBe(301);
    expect(res?.headers.get("Location")).toBe("https://webfreeform.com/pricing?a=1");
    expect(get("http://api.webfreeform.com/health")?.headers.get("Location")).toBe("https://api.webfreeform.com/health");
  });
  it("uses 308 for non-GET so a POST keeps its method and body", () => {
    expect(get("http://api.webfreeform.com/submit/k", "POST")?.status).toBe(308);
  });
  it("leaves https and non-production alone", () => {
    expect(get("https://webfreeform.com/")).toBeNull();
    const u = "http://localhost:4321/";
    expect(httpsRedirect(new Request(u), new URL(u), false)).toBeNull();
  });
});

describe("canonical site URLs", () => {
  it("strips .html and /index.html", () => {
    expect(canon("https://x.test/index.html")).toBe("https://x.test/");
    expect(canon("https://x.test/pricing.html")).toBe("https://x.test/pricing");
    expect(canon("https://x.test/docs/index.html")).toBe("https://x.test/docs");
  });
  it("collapses repeated slashes and trailing slashes, keeping the query", () => {
    expect(canon("https://x.test//pricing")).toBe("https://x.test/pricing");
    expect(canon("https://x.test/docs//forms/")).toBe("https://x.test/docs/forms");
    expect(canon("https://x.test/pricing/?ref=a")).toBe("https://x.test/pricing?ref=a");
    expect(canon("https://x.test/pricing.html?ref=a")).toBe("https://x.test/pricing?ref=a");
  });
  it("sends /sitemap.xml to the sitemap index", () => {
    expect(canon("https://x.test/sitemap.xml")).toBe("https://x.test/sitemap-index.xml");
  });
  it("leaves canonical URLs, other extensions and build paths alone", () => {
    for (const u of ["/", "/pricing", "/sitemap-index.xml", "/rss.xml", "/og.png", "/llms.txt", "/_app/index.html", "/_astro/a.css", "/@vite/client"]) {
      expect(canon(`https://x.test${u}`)).toBeNull();
    }
  });
});

describe("public file caching", () => {
  const asset = (pathname: string, init: ResponseInit = {}, dev = false) =>
    secureSiteResponse(
      new Response("x", { headers: { "content-type": "image/png", "cache-control": "public, max-age=0, must-revalidate" }, ...init }),
      { pathname, prod: true, dev },
    );
  it("gives unhashed images, icons and the manifest a day of caching", () => {
    for (const p of ["/og.png", "/favicon.ico", "/brand/mascot-peek.webp", "/og.svg", "/a.jpg", "/a.jpeg", "/a.avif", "/site.webmanifest"]) {
      expect(isCacheablePublicFile(p)).toBe(true);
      expect(asset(p).headers.get("Cache-Control")).toBe(PUBLIC_FILE_CACHE);
    }
  });
  it("does not touch hashed assets, other files, errors, dev or deliberate endpoint headers", () => {
    expect(isCacheablePublicFile("/_astro/x.abc.png")).toBe(false);
    expect(isCacheablePublicFile("/rss.xml")).toBe(false);
    expect(asset("/og.png", { status: 404 }).headers.get("Cache-Control")).toContain("max-age=0");
    expect(asset("/og.png", {}, true).headers.get("Cache-Control")).toContain("max-age=0");
    const own = secureSiteResponse(new Response("x", { headers: { "content-type": "image/png", "cache-control": "no-store" } }), {
      pathname: "/x.png",
      prod: true,
      dev: false,
    });
    expect(own.headers.get("Cache-Control")).toBe("no-store");
  });
  it("marks feeds and llms files noindex, and points docs Markdown copies at their HTML page", () => {
    const file = (pathname: string, type: string, status = 200) =>
      secureSiteResponse(new Response("x", { status, headers: { "content-type": type } }), {
        pathname,
        prod: true,
        dev: false,
        origin: "https://webfreeform.com",
      });
    for (const p of ["/rss.xml", "/blog/rss.xml", "/llms.txt", "/llms-full.txt"]) {
      expect(file(p, "application/xml").headers.get("X-Robots-Tag")).toBe("noindex");
    }
    expect(file("/og.png", "image/png").headers.get("X-Robots-Tag")).toBeNull();
    expect(file("/docs/forms/html-forms.md", "text/markdown").headers.get("Link")).toBe(
      '<https://webfreeform.com/docs/forms/html-forms>; rel="canonical"',
    );
    expect(file("/docs/forms/missing.md", "text/markdown", 404).headers.get("Link")).toBeNull();
    expect(file("/readme.md", "text/markdown").headers.get("Link")).toBeNull();
  });
  it("leaves HTML caching alone", () => {
    const html = secureSiteResponse(new Response("<p>x</p>", {
        // A preset CSP returns before the HTMLRewriter step, which Node does not have.
        headers: { "content-type": "text/html", "cache-control": "max-age=0", "content-security-policy": "default-src 'self'" },
      }), {
      pathname: "/pricing",
      prod: true,
      dev: false,
    });
    expect(html.headers.get("Cache-Control")).toBe("max-age=0");
  });
});

describe("app host indexing", () => {
  it("SPA shell responses carry noindex, nofollow", () => {
    const res = secureSpaResponse(new Response("<html></html>"), { prod: true, dev: false, pathname: "/login" });
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });
  it("robots.txt allows crawling so the noindex is visible", async () => {
    const res = appRobotsTxt();
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    expect(await res.text()).toBe("User-agent: *\nAllow: /\n");
  });
});

describe("public/_headers", () => {
  it("adds nosniff to hashed assets and sets no Cache-Control (the adapter injects that)", () => {
    const file = readFileSync(new URL("../../public/_headers", import.meta.url), "utf8");
    expect(file).toMatch(/^\/_astro\/\*\n {2}X-Content-Type-Options: nosniff$/m);
    // A Cache-Control rule here would make the adapter skip its own immutable rule for /_astro/*.
    expect(file).not.toMatch(/^\s+cache-control\s*:/im);
  });
});
