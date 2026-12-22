/**
 * /llms.txt (https://llmstxt.org): a short, factual summary for AI assistants, with links to the key pages.
 * The docs sections are generated from the docs content collection, so every docs page is listed with its
 * description and the file cannot drift from the site. Full text: /llms-full.txt; one page: /docs/<slug>.md.
 */
import type { APIRoute } from "astro";
import { docHref, getDocsNav } from "../components/docs/nav";
import { getPosts, postHref } from "../lib/blog";
import { SITE } from "../data/site";

export const prerender = true;

const u = (path: string) => `${SITE.url}${path}`;

/** Site pages worth reading, in order. Paths must be real pages. */
const SITE_PAGES: { title: string; path: string; note: string }[] = [
  { title: "Features", path: "/features", note: "everything a form gets, on every plan" },
  { title: "Pricing", path: "/pricing", note: "the Free plan has every feature; Pro ($15/month) and Agency ($39/month) raise the limits" },
  { title: "Self-host", path: "/self-host", note: "run WebfreeForm on your own Cloudflare account" },
  { title: "Security and privacy", path: "/security", note: "how keys, submissions and email are handled" },
  { title: "Deliverability", path: "/deliverability", note: "how notification email is sent and authenticated" },
  { title: "Form backend alternatives", path: "/alternatives", note: "WebfreeForm next to other form backends" },
  { title: "WebfreeForm vs Web3Forms", path: "/compare/web3forms", note: "feature and policy differences" },
  { title: "WebfreeForm vs Formspree", path: "/compare/formspree", note: "feature and policy differences" },
  { title: "WebfreeForm vs Netlify Forms", path: "/compare/netlify-forms", note: "feature and policy differences" },
  { title: "WebfreeForm vs FormSubmit", path: "/compare/formsubmit", note: "feature and policy differences" },
  { title: "FAQ and troubleshooting", path: "/docs/help/faq", note: "common questions and error fixes" },
];

export const GET: APIRoute = async () => {
  const nav = await getDocsNav();
  const posts = await getPosts();
  const blog = posts.length
    ? `## Blog\n\n${posts.map((p) => `- [${p.data.title}](${u(postHref(p))}): ${p.data.description}`).join("\n")}\n\n`
    : "";
  const docs = nav
    .map(
      (g) =>
        `## ${g.section}\n\n` +
        g.items
          .map((d) => {
            const soon = d.data.status === "coming-soon" ? " (coming soon)" : "";
            return `- [${d.data.title}${soon}](${u(docHref(d.id))}): ${d.data.description}`;
          })
          .join("\n"),
    )
    .join("\n\n");

  const body = `# WebfreeForm

> WebfreeForm is an open-source form backend for static sites (AGPL-3.0). Point an HTML form at ${SITE.endpoint} with a hidden access_key field. Each submission is stored in a dashboard and emailed to the form's verified recipients. It runs on Cloudflare Workers, and you can self-host it on your own Cloudflare account.

Key facts:

- Endpoint: POST ${SITE.endpoint} (or /submit/<access_key>). Accepts HTML form posts, JSON and multipart. JSON requests (or Accept: application/json) get a JSON reply; HTML posts get a 303 redirect to the redirect field, the form's saved redirect URL or a default thank-you page.
- Field names match Web3Forms: access_key, subject, from_name, replyto, redirect, botcheck. The webhook field picks one of the form's own registered webhooks when the owner switches it on. Reserved _utm_source, _utm_medium, _utm_campaign, _utm_term, _utm_content and _referrer fields record where the visitor came from; the client script wff.js fills them in unless its tag has data-source="off".
- Email goes only to recipient addresses that confirmed by clicking a link: up to 2 per form on the Free plan and 5 on Pro, one email each. Every notification has a one-click unsubscribe link. Per-recipient routing rules (only when a field matches), a daily digest instead of one email per submission, four preset templates or a custom HTML template. Notifications show readable field labels, hide empty fields, and link to Reply, View in dashboard and Mark as spam.
- Spam: honeypot (botcheck), a content filter and an AI spam check by default; per-form spam rules (blocked words, emails, domains and countries, and a duplicate filter); optional Cloudflare Turnstile, hCaptcha or reCAPTCHA v3 with your own keys; an allowed-domains list; rate limits of 20 submissions a minute per IP and 120 per access key (HTTP 429).
- AI spam check: on by default on every plan. It reads the subject and field values of submissions that passed the other checks, using Jev by TypeSafe through OpenRouter with zero data retention, and marks a submission as spam when the model is at least 85% sure. If the model is slow or fails, the submission is treated as clean.
- Free plan: every feature, with fair limits. 500 submissions a month per account (then HTTP 429 until the 1st of the next month, UTC), unlimited forms, 2 verified recipients per form, 30 days of history (spam 7 days) and a team of 3. Pro (20,000 submissions a month, 5 recipients per form, 1 year or forever history) and Agency (50,000 submissions a month, 20 recipients per form) are on sale now: Pro costs $15 a month or $149 a year and Agency $39 a month or $399 a year. Buy them in the dashboard under Account, Billing; Dodo Payments handles payment, tax and invoices.
- Privacy: IP addresses are stored only as a keyed hash. No tracking pixels in emails, no advertising cookies; the website sets Google Analytics cookies only after a visitor accepts them, and the dashboard and submit endpoint set none.
- Integrations (on every plan, Free included, up to 5 per form): webhooks (signed JSON POST, retries, delivery log), Slack (incoming webhook), Discord (channel webhook) and Google Sheets (one row per submission; uses only the drive.file permission). Telegram is built but coming soon. Spam is never sent to an integration.
- Google Sheets is built in and on WebfreeForm's Free plan, with no Zapier needed. As checked on 13 December 2026, Web3Forms, Formspree, Forminit, Basin, Formspark and Static Forms require a paid plan for Google Sheets, and Netlify Forms and Formcarry reach it only through Zapier. Sources: ${u("/docs/integrations/google-sheets#google-sheets-on-other-form-backends")}.
- Also on the Free plan: file uploads (up to 5 files and 10 MB per submission), an autoresponder, a REST API for submissions (OpenAPI 3.1 spec at https://api.webfreeform.com/v1/openapi.json) and an MCP server at https://api.webfreeform.com/mcp for AI assistants such as Claude, Codex, Cursor, VS Code and OpenCode. A coding agent can create a form (create_form), get ready-to-paste code with the access key filled in (get_form_code), set allowed domains, redirect, spam protection and integrations (update_form, add_integration), and read submissions. Assistants sign in with OAuth in the browser, or use an API key. The dashboard has a copy-and-paste setup prompt for each assistant.
- Dashboard inbox: unread, starred and archived views, search and filters, internal notes, lead status with assignee and follow-up date, editing, bulk actions, keyboard shortcuts, CSV and JSON export, and a per-form Insights card (submissions per day, top countries and sources).
- Made by: ${SITE.maker.name}, an independent web builder from India (${SITE.maker.url}). Source code: ${SITE.github}.
- Every docs page is also available as Markdown at its URL plus ".md" (for example ${u("/docs/getting-started/quickstart.md")}). All docs in one file: ${u("/llms-full.txt")}.

${docs}

${blog}## Site

${SITE_PAGES.map((p) => `- [${p.title}](${u(p.path)}): ${p.note}`).join("\n")}

## Optional

- [All docs as Markdown](${u("/llms-full.txt")}): every docs page in one file
- [Changelog](${u("/changelog")}): release notes (also as RSS at ${u("/rss.xml")})
- [About](${u("/about")})
- [Privacy policy](${u("/legal/privacy")})
${SITE.githubPublic ? `- [Source code](${SITE.github}): AGPL-3.0 repository\n` : ""}`;
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
