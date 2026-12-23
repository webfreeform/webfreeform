/**
 * Changelog entries: the single source for /changelog and /rss.xml. Newest first.
 * Dates are the day the change went live on webfreeform.com (YYYY-MM-DD, UTC).
 * Underscore prefix: Astro does not turn this file into a route.
 */

export interface ChangelogEntry {
  /** YYYY-MM-DD. Also the anchor id on /changelog, unless `id` is set. */
  date: string;
  /** Anchor id when a second entry shares a date (the first one keeps the bare date, so old links still work). */
  id?: string;
  title: string;
  /** Release label, if the entry starts a version. */
  version?: string;
  summary: string;
  items: string[];
}

export const entries: ChangelogEntry[] = [
  {
    date: "2026-12-23",
    version: "v1.4",
    title: "A Small Credit Link In New Form Code",
    summary: "The example forms you copy from us now end with a small \"Form by WebfreeForm\" link. Forms already on your site stay as they are.",
    items: [
      "The link is in the HTML, React, Astro, Next.js, Vue and Svelte examples on the Setup tab, in the code the get_form_code tool gives to coding agents, and in the quick start guide.",
      "It is ordinary HTML in the code you paste, marked nofollow, and the form works without it.",
    ],
  },
  {
    date: "2026-12-22",
    version: "v1.3",
    title: "Fixes From A Full Code Review",
    summary: "We went through the whole code base and fixed what we found in email delivery, billing, form settings and the docs.",
    items: [
      "Email delivery: when a step fails after a submission is stored, its notification, integrations and autoresponse are tried again, and nothing that already went out is queued twice. A submission you delete in the meantime stays deleted.",
      "Files sent with a submission are kept for 24 hours until it is stored, so a late retry still finds them.",
      "Billing: Cancel stops the renewal of every subscription on the account. If Dodo Payments can't be reached when an account is deleted, we keep trying until its renewal is stopped.",
      "Form settings: saving one section keeps your unsaved changes in the others. Allowed domains keep *.example.com, which covers every subdomain.",
      "Submissions: bulk actions work on more than 100 rows at a time, and the submissions list in the API answers much faster on large accounts.",
      "wff.js: resetting a form also clears its uploaded files and captcha. Adding the script tag again scans the page for new forms.",
      "Docs: corrected the rate limits (120 requests a minute per access key, and a one-hour block for an IP address that goes over its limit twice within 10 minutes) and the retry times.",
      "Self-hosting: apply migration 0026 before you deploy. It adds two indexes.",
    ],
  },
  {
    date: "2026-12-20",
    version: "v1.2",
    title: "See Which Websites Use Your Form",
    summary: "Each form now lists the websites that send to it, and tells you when a site you don't know starts using your access key.",
    items: [
      "Where this form is used: a new card on the form's Setup tab shows each website with its number of messages, when the last one came in and how many submissions were turned away. Local tests are listed separately. The list starts with the submissions you still have stored.",
      "When a second website starts using a form, it is marked as a new site. Press It's mine, or set allowed domains to turn other sites away.",
      "If a form has allowed domains and another website tries to use it, you see that site on the form and can allow it with one click.",
      "A website appears after its first submission. We can't see a form on a page until someone sends it.",
      "We store the website's domain name, the counts and the dates, and nothing about the visitor. The privacy policy now says so.",
    ],
  },
  {
    date: "2026-12-18",
    id: "2026-12-18-restore",
    version: "v1.1",
    title: "Restore Deleted Forms, And A Clear Answer For Deleted Keys",
    summary:
      "A deleted form can now be restored for 30 days with the same access key, and we tell you when a website still sends messages to a form you deleted.",
    items: [
      "Restore: deleted forms stay under Forms > Recently deleted for 30 days. Restoring one brings back its settings, its submissions and the same access key, so the sites that use it work again without changes. Right after a delete, the message has an Undo button.",
      "Before you delete a form, the confirm box shows how many messages it got in the last 30 days and from which sites, and offers to pause it instead.",
      "A deleted form's key gets its own answer now: \"This form was deleted\", with HTTP 410 and the code form_deleted, where it used to say \"Invalid access key\". Every access key error has a code, listed in the POST /submit reference.",
      "When a website still sends messages to a form you deleted, we email you (at most three times, at most once a day) and show a notice on the Forms page. Three days before a deleted form is removed for good, we send one last email if a site used it that week.",
      "Access keys pasted in capital letters work.",
      "Self-hosting: WFF_CONTACT_ACCESS_KEY sets your own contact page's key, and WFF_WATCH_FORM_KEYS has the keys your sites use checked once a day. A deploy stops if the contact page's form is deleted or paused.",
    ],
  },
  {
    date: "2026-12-18",
    version: "v1.0",
    title: "Add One Email To Many Forms",
    summary: "A linked email can now be added to many forms at once, or taken off them, from Linked emails in the dashboard.",
    items: [
      "Each verified email has a Choose forms list. Tick forms to send their submissions to that email, and untick them to stop.",
      "Forms that already have as many recipients as your plan allows, and forms that need this email as their only To recipient, are skipped, and the message names them.",
    ],
  },
  {
    date: "2026-12-15",
    id: "2026-12-15-paid-plans",
    title: "Pro And Agency Are On Sale",
    summary: "You can now upgrade to Pro or Agency from Billing in the dashboard. Free keeps every feature; the paid plans raise the limits.",
    items: [
      "Pro is $15 a month or $149 a year, with 20,000 submissions a month and 5 recipients per form. Agency is $39 a month or $399 a year, with 50,000 submissions a month and 20 recipients per form.",
      "You pay by card through Dodo Payments, which adds sales tax or VAT where it applies and sends the invoice.",
      "Switch plans at any time; the difference is worked out pro rata. Cancel at any time and the plan runs to the end of the period you paid for.",
      "Ask within 14 days of a payment and we refund it in full. The terms of service now have a Paid Plans And Billing section, and the privacy policy lists Dodo Payments.",
    ],
  },
  {
    date: "2026-12-15",
    title: "WebfreeForm Is Open Source",
    summary: "The full source code is now public on GitHub under the AGPL-3.0 licence, so you can read it, run your own copy on Cloudflare, or send a fix.",
    items: [
      "Source code: https://github.com/webfreeform/webfreeform. It is the same code that runs webfreeform.com: the website, the API and the dashboard.",
      "Self-hosting: the guide at /docs/self-hosting/cloudflare now has the real clone command and a short list of security notes for your own instance.",
      "Security: report a problem privately through GitHub's vulnerability reporting or the contact page, as SECURITY.md explains. We fixed four small issues before publishing: captcha test keys are now refused in production, development sign-in routes check the request is local, two endpoints read request bodies with a size cap, and the app connection screen no longer ticks Manage forms by default.",
      "A GitHub link is now in the site header and footer.",
    ],
  },
  {
    date: "2026-12-14",
    id: "2026-12-14-free-plan",
    title: "Every Feature On Free, An AI Spam Check, Leads And An MCP Server",
    summary: "The Free plan now includes every feature for good, with fair limits. This update also adds an AI spam check, a bigger inbox, email routing and an MCP server.",
    items: [
      "Plans: Free keeps every feature for good, with 500 submissions a month, 2 verified recipients per form and 30 days of history. Pro will include 20,000 submissions a month, up from the 10,000 we planned. Pro and Agency are coming soon and have no prices yet.",
      "Integrations are on every plan: webhooks, Slack, Discord and Google Sheets, up to 5 per form. Telegram is built and switches on soon.",
      "AI spam check, on by default for every form and plan. It reads submissions that passed the other checks and moves one to Spam when the model is at least 85% sure it is spam. It uses Jev by TypeSafe through OpenRouter, with zero data retention, and if the model fails the submission goes through as normal. You can turn it off per form.",
      "Spam rules per form: blocked words, email addresses, email domains and countries, an allow list of countries, and a duplicate filter.",
      "MCP server at https://api.webfreeform.com/mcp, so Claude, Codex, Cursor, VS Code, OpenCode and other MCP clients can create forms, add them to your site, set them up, and list, read and search submissions. Assistants sign in through the browser with OAuth, or use an API key, and the new MCP server page in the dashboard has a setup prompt to copy for each one. The REST API now has an OpenAPI 3.1 spec at /v1/openapi.json.",
      "Inbox: unread, starred and archived views, filters by date, field, lead status and assignee, notes for your team, lead status with an assignee and follow-up date, editing, bulk actions, keyboard shortcuts (J, K, S, E) and JSON export.",
      "Insights and source tracking: a per-form card with submissions per day, top countries and top sources. Our client script records UTM tags and the referring site in reserved _utm_* and _referrer fields; add data-source=\"off\" to its tag to stop it. The REST API returns starred, archived, lead_status and source for each submission.",
      "Email routing: give each recipient a condition such as department is Sales, or a daily digest instead of one email per submission. You can also write your own HTML template, which we clean before sending.",
      "Clearer notification emails: readable field labels, empty fields left out, a preview line, Reply, View in dashboard and Mark as spam links, \"Contact form via WebfreeForm\" as the default sender name, X-WebfreeForm headers for mail filters and [Test] at the start of test emails.",
    ],
  },
  {
    date: "2026-12-14",
    title: "Uploads, Webhooks, Teams And The Submissions API",
    summary: "Most of what Web3Forms charges for is now included on every account, with fair limits.",
    items: [
      "File uploads: up to 5 files and 10 MB per submission, stored privately on Cloudflare R2. Uploads are off until you switch them on for a form, dangerous file types are refused, and download links expire.",
      "Webhooks, Slack, Discord and Google Sheets, with signed requests, retries and a delivery log for each form. Google Sheets adds a row per submission to a spreadsheet we create or one you pick. Telegram is built and switches on soon.",
      "An autoresponder that emails the visitor a short reply in our layout. It needs a captcha on the form and has a daily cap.",
      "Notification options: CC and BCC to verified recipients, a fixed Reply-To, {field:name} tokens in the subject and intro, four template presets, threading and an optional visitor IP line.",
      "A REST API for listing, fetching and creating submissions, with scoped keys that are shown once and stored hashed.",
      "Teams: invite up to 3 people. Admins manage forms, settings and integrations; members read submissions. Switch between workspaces from the sidebar.",
      "Account: a time zone for dashboard dates, a monthly report, usage alerts at 90% and 100% that you can turn off, a list of addresses we no longer email, and a way to undo an account deletion by signing in within 30 days.",
    ],
  },
  {
    date: "2026-12-13",
    title: "Automatic Deletion, Unsubscribe Links And The Free Monthly Limit",
    summary: "Three things the site already promised now run in production, Free forms take fewer recipients, and the code has a licence.",
    items: [
      "Submissions are deleted automatically when their form's retention period ends: 30 days by default on Free, and 7 days for spam. A clean-up job runs every five minutes. Submissions stored before this change got an expiry date too.",
      "Every notification email has an Unsubscribe link in its footer and the one-click unsubscribe headers (RFC 8058) that mail apps use for their own button. The link opens a confirmation page; nothing changes until the recipient confirms.",
      "The Free plan now stops at 500 submissions a month. After that, submissions get an HTTP 429 error with a plain message until the 1st of the next month (UTC). Spam doesn't count, and account owners get an email at 80% and at 100%.",
      "The Free plan now allows 2 verified recipients per form, down from 5. Pro stays at 5.",
      "WebfreeForm is open source under the GNU Affero General Public License v3.0 (AGPL-3.0).",
      "The dashboard has a new design that matches this website. The overview shows four cards: submissions this month, total submissions, spam caught and forms.",
    ],
  },
  {
    date: "2026-12-12",
    version: "v0.1",
    title: "WebfreeForm Goes Live",
    summary: "WebfreeForm went live at webfreeform.com with the full path from an HTML form to a verified inbox.",
    items: [
      "Submit endpoint for HTML, JSON and multipart posts, using the same field names as Web3Forms (access_key, subject, redirect, botcheck and more).",
      "Redirects after HTML posts, to your own thank-you page or ours.",
      "Spam protection: a honeypot field and a content filter, both on by default, plus Cloudflare Turnstile, hCaptcha or reCAPTCHA v3 with your own keys. Flagged submissions go to a Spam folder and are never emailed; honeypot hits are dropped.",
      "Rate limits of 20 submissions a minute per IP address and 60 per access key, and an allowed-domains list per form.",
      "Up to 5 verified recipients per form. Each gets its own email, and each address is checked again just before sending.",
      "Dashboard: sign in with an email link or Google, create and pause forms, read the inbox and Spam folder, search, export CSV and set a retention period.",
      "Documentation, with guides for plain HTML, React, Next.js, Astro, Vue and Svelte.",
    ],
  },
];

/** Not dated and not in the feed: work that has no code yet. */
export const comingSoon: string[] = [
  "Telegram integration (built, switching on soon)",
  "Paid plans and billing",
  "A Deploy to Cloudflare button for self-hosting",
];

/** "2026-12-13" → "13 December 2026". */
export function formatDate(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}
