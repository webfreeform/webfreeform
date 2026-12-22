---
title: Self-Host A Form Backend On Cloudflare
description: Self-host the WebfreeForm form backend on Cloudflare Workers with D1, KV, Queues and Email Sending. Step-by-step setup, secrets, costs and troubleshooting.
section: Self-hosting
order: 1
navTitle: Self-Host On Cloudflare
seoTitle: "Self-Host A Form Backend On Cloudflare Workers And D1"
updated: 2026-12-15
---

You can self-host a form backend on Cloudflare by running your own copy of WebfreeForm in your Cloudflare account: the website, the dashboard and the submit API, on one Worker with a D1 database. WebfreeForm is open source under the [AGPL-3.0 licence](https://www.gnu.org/licenses/agpl-3.0.html). If you change the code and offer it to others over a network, the licence requires you to publish your changes.

> The self-hosting guide is being finalised. The outline below matches the current code, but commands and names may still change before the first tagged release. A one-click "Deploy to Cloudflare" button is coming soon.

This page is also a practical Cloudflare Workers tutorial for a real app: it covers every resource the Worker needs, the order to create them in, the secrets, the database migrations and custom domains, what it costs on Cloudflare's published pricing, and the problems you are most likely to hit.

## What You Need

| Requirement | Why |
|---|---|
| A Cloudflare account on the **Workers Paid** plan ($5 a month minimum) | On Workers Free, Cloudflare's Email Sending only delivers to addresses verified in your Cloudflare account, so notifications to anyone else would fail. |
| A domain whose DNS is on Cloudflare, with **Email Sending** set up | Notifications are sent from an address on your domain, with SPF, DKIM and DMARC records added by Cloudflare. |
| A current Node.js LTS release and **pnpm** | To install dependencies and build. |
| Git | To get the source code. |

Everything else (database, cache, queue) lives in your Cloudflare account. There is no separate server to run or patch.

## How It Runs On Cloudflare

One Cloudflare Worker serves three hostnames:

| Host | Serves |
|---|---|
| your domain, for example `forms.example.com` | Website and docs |
| `api.<your domain>` | `POST /submit`, `/health` and unsubscribe links |
| `app.<your domain>` | The dashboard and its API |

The same Worker also runs a queue consumer, which stores submissions and sends one email per verified recipient, and a scheduled job every five minutes that deletes expired submissions and old sign-in tokens.

<figure class="wff-figure"><img src="/images/docs/self-hosting/cloudflare/cloudflare-self-host-architecture-1600.webp" srcset="/images/docs/self-hosting/cloudflare/cloudflare-self-host-architecture-800.webp 800w, /images/docs/self-hosting/cloudflare/cloudflare-self-host-architecture-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Self-hosted form backend on Cloudflare: three hostnames point to one Worker, which uses a D1 database, KV cache and Queues, with a cron job every 5 minutes" width="1600" height="900" loading="lazy" decoding="async"><figcaption>Three hostnames, one Worker. D1 holds the data, KV caches settings, Queues do the background work, and a cron job deletes expired data every five minutes.</figcaption></figure>

| Binding | Product | Used for |
|---|---|---|
| `DB` | D1 | Users, forms, recipients and submissions. |
| `CACHE` | Workers KV | Short-lived cache of form settings, IP blocks and monthly-limit flags. |
| `JOBS` | Queues | Storing submissions and sending emails in the background, with a dead-letter queue. |
| `EMAIL` | Email Sending | Notification and sign-in emails. |
| `RL_SUBMIT_IP`, `RL_SUBMIT_KEY` | Rate Limiting | 20 submissions a minute per IP and 120 per access key. |

### Why Cloudflare D1

Cloudflare D1 is a SQLite database that the Worker reaches through a binding, with no connection strings or database server. Every table WebfreeForm uses lives in one D1 database named `webfreeform-db` by default, and the schema is a set of plain SQL files in the `migrations/` folder. Plan limits live in a `plans` table in the same database, so you change them with SQL rather than code.

## Configuration

You don't edit `cloudflare.config.ts`. Values that differ per installation come from environment variables at build time:

| Variable | Default | Purpose |
|---|---|---|
| `WFF_SITE_HOST` | `webfreeform.com` | Main site host. Set this to your own domain. |
| `WFF_API_HOST` | `api.<site>` | Public API host. |
| `WFF_APP_HOST` | `app.<site>` | Dashboard host. |
| `WFF_D1_ID` | unset (looked up or created by name) | D1 database ID. Pin it after the first deploy. |
| `WFF_KV_ID` | unset (created) | KV namespace ID. Pin it after the first deploy. |
| `WFF_MAIL_FROM` | `notifications@notify.<site>` | From address, on a domain onboarded to Email Sending. |
| `WFF_GOOGLE_CLIENT_ID` | empty (Google sign-in off) | Google OAuth client ID, if you want Google sign-in. |
| `WFF_SITE_INDEXABLE` | unset | See [Search engines](#search-engines). |

The `cf` command-line tool also reads `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_API_TOKEN` when you deploy from CI.

Secrets are set on the Worker, not in the build:

| Secret | Required | Purpose |
|---|---|---|
| `SECRET_KEY` | Yes | Encrypts stored captcha secrets, hashes IP addresses, signs links and signs sign-in sessions. Keep a copy: if you lose it, stored captcha secrets become unreadable. Rotating it signs everyone out. |
| `GOOGLE_CLIENT_SECRET` | Declared in production | Google OAuth client secret. Set it before or with the first deploy. |

## Step-By-Step Setup

### 1. Prepare The Cloudflare Account

Upgrade the account to Workers Paid and add your domain as a zone, then wait until the zone shows **Active**. Turn on two-factor authentication for every member of the account. Under SSL/TLS, use **Full (strict)** and turn on **Always Use HTTPS**.

### 2. Onboard Your Sending Domain

In the Cloudflare dashboard, open **Email Sending** and onboard the domain or subdomain you will send from, for example `notify.example.com`. Cloudflare adds the SPF, DKIM and bounce records, and a DMARC record if you don't already have one. If other services already send mail as your domain, create your own DMARC record first with `p=none` and tighten it once reports look clean. This step can take the longest, so start it first.

### 3. Get The Code

The source code is on [GitHub](https://github.com/webfreeform/webfreeform) under the AGPL-3.0 licence.

```bash
git clone https://github.com/webfreeform/webfreeform.git
cd webfreeform
pnpm install
```

### 4. Create The Cloudflare Resources

You need a D1 database (`webfreeform-db`), a KV namespace, and two queues: `wff-jobs` and the dead-letter queue `wff-jobs-dlq`. The first deploy can create the database, namespace and main queue for you, but creating them yourself in the Cloudflare dashboard means you know their IDs from the start. Then export the variables:

```bash
export CLOUDFLARE_ACCOUNT_ID=...
export WFF_SITE_HOST=forms.example.com
export WFF_MAIL_FROM=notifications@notify.example.com
export WFF_D1_ID=...   # once the database exists
export WFF_KV_ID=...   # once the namespace exists
```

If the first deploy reports that the dead-letter queue is missing, create `wff-jobs-dlq` and deploy again.

### 5. Set The Secrets

Set `SECRET_KEY` to a long random value. Never reuse the development value.

```bash
openssl rand -base64 48 | pnpm exec cf workers secrets update SECRET_KEY --worker webfreeform
```

A secret can only be attached to a Worker that exists. On a brand-new account, either deploy once with a secrets file that you delete straight afterwards, or deploy, expect the health check to fail, then set the secret. Store a copy of `SECRET_KEY` in a password manager.

### 6. Apply The D1 Migrations

Apply the SQL files in `migrations/` to your D1 database before deploying code that needs them:

```bash
pnpm run db:migrate:remote
```

This applies each file in order and records it, so running it again only applies new ones. The first migration also creates the `plans` table with its default rows.

### 7. Build And Deploy

```bash
pnpm run deploy
```

This builds the dashboard, builds the site and Worker, and deploys them. In production mode, the config attaches your three hostnames as Workers Custom Domains, and Cloudflare creates their DNS records and certificates. The `workers.dev` address is turned off.

For custom domains to attach, the zone must be active in the same account and there must be no existing DNS record with the same name. Delete any placeholder `A`, `AAAA` or `CNAME` record for the site, `api` or `app` names first.

### 8. Check It Works

1. Open `https://api.<your domain>/health`. It should answer with `"ok":true` and `"env":"production"`.
2. Sign up on `https://app.<your domain>` with your own email. The sign-in link arriving proves Email Sending works.
3. Create a form and use **Send test submission** on its Setup tab. The notification should arrive, and in Gmail's "Show original" SPF, DKIM and DMARC should all show PASS.
4. Send a submission containing the word `casino`. It should land in the Spam tab and not be emailed.

## Plan Limits On Your Instance

Limits come from the `plans` table in your D1 database. New accounts get the `free` row: 500 submissions a month, 2 recipients per form, 30 days of retention and 7 days for spam. To change them, edit that row in the D1 console in the Cloudflare dashboard. A `NULL` in `monthly_submissions` means unlimited, and a `NULL` in `default_retention_days` keeps submissions until someone deletes them:

```sql
UPDATE plans SET monthly_submissions = NULL, default_retention_days = 365 WHERE id = 'free';
```

To lift the limit for one person only, set `submission_limit_override` on their row in `users`. We charge nothing for self-hosting; your only costs are Cloudflare's.

## What It Costs On Cloudflare

These figures come from Cloudflare's public pricing pages for [Workers, KV and Queues](https://developers.cloudflare.com/workers/platform/pricing/), [D1](https://developers.cloudflare.com/d1/platform/pricing/) and [Email Sending](https://developers.cloudflare.com/email-service/platform/pricing/), as read on 13 December 2026. Prices are in US dollars and can change, so check those pages before you rely on them.

| Product | Included with Workers Paid each month | Beyond that |
|---|---|---|
| Workers Paid plan | $5 minimum charge per account | |
| Workers requests | 10 million | $0.30 per million |
| Workers CPU time | 30 million CPU milliseconds | $0.02 per million CPU milliseconds |
| D1 | 25 billion rows read, 50 million rows written, 5 GB storage | $0.001 per million rows read, $1.00 per million rows written, $0.75 per GB-month |
| Workers KV | 10 million reads, 1 million writes, 1 GB storage | $0.50 per million reads, $5.00 per million writes, $0.50 per GB-month |
| Queues | 1 million operations | $0.40 per million operations |
| Email Sending | 3,000 emails | $0.35 per 1,000 emails |

Cron triggers have no separate price on that page; they count as Worker requests and CPU time. The Workers pricing page doesn't list a separate charge for the Rate Limiting binding.

Queues bill one operation for each 64 KB written, read or deleted, so a small message usually costs three operations. Each submission puts one message on the queue to be stored, plus one per recipient to be emailed. With one recipient, that is about six operations per submission, so the included million covers well over 100,000 submissions a month before retries.

Two worked examples, ignoring the small D1 and KV usage that stays inside the included amounts:

- 500 submissions a month, one recipient each: 500 emails and about 3,000 queue operations. Everything is inside the included amounts, so the bill is the $5 minimum.
- 10,000 submissions a month, two recipients each: 20,000 emails, of which 17,000 are over the included 3,000. That adds 17 × $0.35 = $5.95, for about $10.95 in total.

Email is usually the first thing to grow. Spam is never emailed, so it adds queue and database work but no email cost.

## Search Engines

A self-hosted copy also serves the WebfreeForm website and docs. When `WFF_SITE_HOST` is anything other than `webfreeform.com`, every page is marked `noindex` and the sitemap is empty, so your copy doesn't compete with the official site in search results. Set `WFF_SITE_INDEXABLE=true` at build time to allow indexing, or `WFF_SITE_INDEXABLE=false` to force `noindex` everywhere, for example on a staging copy.

## Local Development

```bash
pnpm install
pnpm dev
```

In development, emails are never sent. They are written to a local outbox you can read at `/dev/inbox`, and a demo form is available for testing. Rate limits are higher, and an IP block lasts one minute instead of an hour. Development uses a fixed `SECRET_KEY`, which is why production must always have its own.

Never make a development server reachable from the internet, whether through a tunnel or by running `pnpm dev` on a public server. Development has a one-click sign-in for testing that can sign in as any account.

## Security Notes For Your Instance

- **Keep the rate limiters.** `cf deploy` creates the Rate Limiting bindings. If you remove them, `/submit` runs without per-IP and per-key limits.
- **Allowed domains stop other websites, not scripts.** Browsers send an honest `Origin` header, so the list stops another site from posting to your form. A script can send any header it likes, so turn on a captcha when you need to stop bots.
- **Captcha test keys are refused in production.** The test keys published by Cloudflare, hCaptcha and Google pass every request, so a form can't be saved with one.
- **Report a vulnerability privately.** See [SECURITY.md](https://github.com/webfreeform/webfreeform/blob/main/SECURITY.md).

## Updating And Rolling Back

To update, pull the latest code, install, apply any new migrations, and deploy again. Release notes will flag any migration that needs attention. Migrations are written to be additive and never drop or rename anything, so rolling back means redeploying the previous Worker version from **Deployments** in the Cloudflare dashboard, without touching the database.

To stop all email in an emergency, pause the `wff-jobs` queue consumer in the Queues dashboard. Submissions keep arriving and wait in the queue until you resume it.

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Deploy fails while attaching a custom domain | A DNS record with the same name already exists, or the zone isn't active in this account. Delete the placeholder record and deploy again. |
| `/health` fails right after the first deploy | `SECRET_KEY` isn't set yet. Set it and try again. |
| Errors mention a missing table | The migrations weren't applied to this database. Run `pnpm run db:migrate:remote` with the right `WFF_D1_ID`. |
| A second deploy creates a new, empty database | `WFF_D1_ID` or `WFF_KV_ID` wasn't set. Pin both to the IDs from the first deploy. |
| No emails arrive | The sending domain isn't onboarded to Email Sending, or `WFF_MAIL_FROM` isn't on that domain. Check the Worker logs for the error code. |
| Messages pile up in `wff-jobs-dlq` | Jobs failed five times in a row. Read the Worker logs, fix the cause, and inspect the stored messages in the Queues dashboard. |
| Every captcha form fails with "not set up correctly" | `SECRET_KEY` changed, so stored captcha secrets can't be decrypted. Paste each form's secret again. |
| Google sign-in shows a redirect error | The OAuth client's redirect URI must be `https://app.<your domain>/api/auth/callback/google`. |

The Worker logs in the Cloudflare dashboard are the first place to look; query strings are redacted there because they can carry tokens.

## Getting Help

[Contact us](/contact?topic=self-host) and include your Cloudflare plan, the release you are on, and any error from `pnpm run deploy` or the Worker logs.

## Related

- [Self-hosted form backend overview](/self-host), with costs compared to the hosted plans.
- [Data handling reference](/docs/help/security-privacy)
- [Form submission API reference](/docs/reference/submit-api)
- [Form spam protection](/docs/features/spam-protection), for the checks your instance runs.
