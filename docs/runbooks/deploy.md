# Runbook: production launch and deploys

Dec 12, 2026 · Owner: platform lane

This runbook takes WebfreeForm from a local checkout to production on Cloudflare. It covers three hostnames, all served by one Worker:

| Host | Serves |
|---|---|
| `webfreeform.com` | Marketing site and docs (Astro) |
| `api.webfreeform.com` | `POST /submit`, `/health`. Every other path redirects 301 to the site. |
| `app.webfreeform.com` | Dashboard SPA (`packages/dashboard`), `/api/*` (dashboard API, same-origin cookies), plus `/submit` and `/health` |

Steps marked **(verify)** could not be checked from a local machine. Check them on the first real deploy.

---

## 0. What the config does

`cloudflare.config.ts` returns a different config for each mode:

- **`development`** (`astro dev`): local simulations, a fixed dev `SECRET_KEY` text binding, no domains, and generous rate limits.
- **`production`** (`astro build`, `cf build`, `cf deploy`): `ENVIRONMENT=production`, `SECRET_KEY` as a **secret** binding, three custom domains, rate limiters, a dead-letter queue (DLQ), and observability with query strings redacted.

Production values that differ between installations are read from environment variables at build time, so you never edit the file:

| Variable | Default | Purpose |
|---|---|---|
| `WFF_SITE_HOST` | `webfreeform.com` | Main site host |
| `WFF_API_HOST` | `api.<site>` | Public API host |
| `WFF_APP_HOST` | `app.<site>` | Dashboard host |
| `WFF_D1_ID` | unset (`cf deploy` provisions/looks up `webfreeform-db` by name) | D1 database ID |
| `WFF_KV_ID` | unset (provisioned) | KV namespace ID for `CACHE` |
| `WFF_MAIL_FROM` | `notifications@notify.<site>` | From address. It must be on an onboarded sending domain. |
| `WFF_GOOGLE_CLIENT_ID` | empty (Google sign-in off) | Google OAuth client ID for Better Auth. It is public, so it is a text binding. |
| `WFF_CONTACT_ACCESS_KEY` | empty (built in for webfreeform.com) | Access key of your site's own `/contact` form. Without one the page shows the form as not set up. |
| `WFF_WATCH_FORM_KEYS` | empty | Form keys to check once a day: `key` or `label=key`, comma separated. The contact form's key is always checked. |
| `WFF_WATCH_ALERT_TO` | empty (each form's owner) | Where the daily check sends its report. Without it, keys with no owner left go to the site's admins. |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | — | Read by `cf` itself |

**Pin the IDs after the first deploy.** `cf deploy` can provision missing resources, but it does not write their IDs back. Once the D1 database and KV namespace exist, set `WFF_D1_ID` and `WFF_KV_ID` so later deploys always bind to the same resources.

---

## 1. Cloudflare account (once)

1. Create or choose the Cloudflare account. Enable two-factor authentication on every member.
2. Upgrade to **Workers Paid** (Workers & Pages > Plans). Email Sending, Queues and the Rate Limiting binding need it.
3. Add the zone `webfreeform.com` (Websites > Add a site). Point the registrar's nameservers at Cloudflare. Wait until the zone shows **Active**.
4. Zone settings:
   - SSL/TLS mode: **Full (strict)**
   - Always Use HTTPS: on
   - Minimum TLS version: 1.2
   - HSTS: leave off in the dashboard. The Worker sends `Strict-Transport-Security: max-age=63072000; includeSubDomains`. Add `preload` only after reviewing every subdomain.

## 2. Email Sending for `notify.webfreeform.com` (once; the long pole)

1. Dashboard > **Compute > Email Service > Email Sending > Onboard Domain**.
2. Onboard the sending domain.
   - Use `notify.webfreeform.com` if the picker offers subdomains.
   - Otherwise onboard the zone and keep sending from `notifications@notify.webfreeform.com`. **(verify)** which of these two the picker allows.
3. Cloudflare adds these records:
   - `MX` and SPF `TXT` on `cf-bounce.<domain>` (`v=spf1 include:_spf.mx.cloudflare.net ~all`)
   - DKIM `TXT` on `cf-bounce._domainkey.<domain>`
   - DMARC `TXT` on `_dmarc.<domain>`, set to `p=reject`, but only if no DMARC record exists yet
4. **DMARC.** If anything else sends mail as `webfreeform.com` (Google Workspace, a newsletter tool), create your own record first: `v=DMARC1; p=none; rua=mailto:dmarc@webfreeform.com`. After two clean weeks of reports, move to `p=quarantine`, then `p=reject`.
5. Optional: set a null SPF on the apex if the apex never sends mail (`v=spf1 -all`). Skip this if Workspace sends from the apex.
6. Check DNS: `dig +short TXT cf-bounce._domainkey.notify.webfreeform.com` (adjust the name to match what you onboarded).

## 3. Resources

`cf deploy` provisions missing D1, KV and Queue resources. To create them explicitly instead (recommended, so you know the IDs), run:

```sh
pnpm exec cf auth login                     # or export CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID
pnpm exec cf cli search "create d1 database"   # then run the command it returns, name: webfreeform-db
pnpm exec cf cli search "create kv namespace"  # name: webfreeform-cache
pnpm exec cf cli search "create queue"         # create: wff-jobs and wff-jobs-dlq
```

Write the D1 and KV IDs into your shell, or into GitHub as `WFF_D1_ID` (secret) and `WFF_KV_ID` (variable).

**(verify)** Whether `cf deploy` creates the dead-letter queue `wff-jobs-dlq` on its own. If the deploy reports that the DLQ is missing, create it as shown above.

## 4. Secrets (once, then on rotation)

`SECRET_KEY` encrypts stored captcha secrets, hashes IPs and signs links. **If you lose it, every stored secret becomes unreadable.** Keep a copy in a password manager.

```sh
openssl rand -base64 48 | pnpm exec cf workers secrets update SECRET_KEY --worker webfreeform
```

**(verify)** Whether `cf workers secrets update` reads the value from stdin. If it does not, pass `--text "<value>"` from a shell that does not record history.

The Worker must exist before you can attach a secret to it. On a brand-new account, use one of these:

- run `cf deploy --secrets-file prod.secrets.env` once, with `SECRET_KEY=...` in a file you delete right after, or
- deploy, which fails health checks until the secret exists, then set the secret.

**`GOOGLE_CLIENT_SECRET`** is declared as a secret in production mode, so set it before (or with) the first deploy:

```sh
pnpm exec cf workers secrets update GOOGLE_CLIENT_SECRET --worker webfreeform
```

Better Auth uses `SECRET_KEY` as its signing secret (`BETTER_AUTH_SECRET` = `SECRET_KEY`). There is no separate secret to set. Rotating `SECRET_KEY` therefore signs everyone out **and** makes stored captcha secrets unreadable. Plan rotations.

Optional platform captcha secrets. They are used when a form picks a provider but stores no key of its own:

```sh
pnpm exec cf workers secrets update TURNSTILE_SECRET_KEY --worker webfreeform
pnpm exec cf workers secrets update HCAPTCHA_SECRET_KEY  --worker webfreeform
pnpm exec cf workers secrets update RECAPTCHA_SECRET_KEY --worker webfreeform
```

These are not declared in `cloudflare.config.ts`, so a deploy does not require them. **(verify)** that secrets set this way survive later `cf deploy` runs. Wrangler keeps them, and `cf` should too. If they disappear, declare each one as `bindings.secret()` and pass `--secrets-file` on deploy.

## 4b. Google OAuth client (sign in with Google)

1. Google Cloud Console: create a project (for example `webfreeform-prod`), then go to **APIs & Services**.
2. **OAuth consent screen:**
   - User type: External
   - App name: WebfreeForm
   - Support email and developer contact: an address you read
   - Authorized domains: `webfreeform.com`
   - Scopes: `openid`, `email`, `profile` only. These are non-sensitive, so no Google verification is needed.
   - Add the privacy policy (`https://webfreeform.com/legal/privacy`) and terms (`https://webfreeform.com/legal/terms`) links.
   - Publish the app ("In production") when you launch. While it is in "Testing", only listed test users can sign in.
3. **Credentials > Create credentials > OAuth client ID > Web application:**
   - Authorized JavaScript origins: `https://app.webfreeform.com`
   - Authorized redirect URIs: `https://app.webfreeform.com/api/auth/callback/google`
   - For local testing, add a second client, or extra entries on a non-production client: `http://localhost:5173` and `http://localhost:5173/api/auth/callback/google`.
4. Store the values:
   - Client ID: set the GitHub variable `WFF_GOOGLE_CLIENT_ID`, or export it before `astro build`. It becomes the `GOOGLE_CLIENT_ID` text binding.
   - Client secret: `cf workers secrets update GOOGLE_CLIENT_SECRET --worker webfreeform`.
5. Local dev: put `GOOGLE_CLIENT_ID=...` and `GOOGLE_CLIENT_SECRET=...` in `.dev.vars`, which is gitignored. Empty values turn Google sign-in off.

The dashboard CSP needs nothing extra for Google sign-in, because it is a top-level navigation. `form-action` lists `https://accounts.google.com` in case sign-in starts from a form POST that redirects there.

## 4c. Integrations: Telegram, Google Sheets and file uploads

Slack, Discord and generic webhooks need no setup. Telegram and Google Sheets are fully built but show **Coming soon** until the values below exist; they switch on from config alone, with no code change. `src/server/integrations/availability.ts` decides, and the API refuses to enable an unavailable type while delivery skips it.

### Telegram

1. In Telegram, open **@BotFather**, send `/newbot`, and pick a name and a username (for example `WebfreeFormBot`). Copy the token.
2. Optional: `/setdescription`, `/setuserpic`. Keep `/setjoingroups` on, so the bot can be added to groups.
3. Secrets (never put the token in a ticket, chat or shell history):

   ```sh
   pnpm exec cf workers secrets update TELEGRAM_BOT_TOKEN --worker webfreeform
   openssl rand -hex 32 | pnpm exec cf workers secrets update TELEGRAM_WEBHOOK_SECRET --worker webfreeform
   ```

   The webhook secret may only use letters, digits, `_` and `-` (Telegram's rule); hex is fine. Keep a copy for step 5.
4. Build variable: `WFF_TELEGRAM_BOT_USERNAME=<username without @>` in `.deploy.env`, then deploy.
5. Register the bot's webhook **once**, from your own terminal. There is deliberately no endpoint in the app that can do this:

   ```sh
   curl -sS "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     --data-urlencode "url=https://api.webfreeform.com/hooks/telegram" \
     --data-urlencode "secret_token=<TELEGRAM_WEBHOOK_SECRET>" \
     --data-urlencode 'allowed_updates=["message","channel_post","my_chat_member"]'
   ```

   Check with `getWebhookInfo` (same URL pattern). Telegram sends the secret in `X-Telegram-Bot-Api-Secret-Token`; the Worker compares it in constant time and answers 401 otherwise.
6. Check: the Integrations tab shows Telegram without the badge. **Connect > Open Telegram** links a chat and the bot posts a confirmation; **Send test** posts a sample.

Rotating the token: update the secret, then run `setWebhook` again. Rotating the webhook secret: update the secret and run `setWebhook` with the new `secret_token` straight after (requests in between get 401 and Telegram retries them).

### Google Sheets

1. Google Cloud Console, the same project as Google sign-in (4b): enable the **Google Sheets API**, **Google Drive API** and **Google Picker API**.
2. OAuth consent screen: add the scope `https://www.googleapis.com/auth/drive.file`. It is non-sensitive but still needs brand verification for production. Privacy policy, terms and app domain as in 4b.
3. OAuth client (the existing web client): add the redirect URI `https://app.webfreeform.com/oauth/google/callback`. The callback runs on the **app** host so it can check that the signed-in user is the one who started the flow (T58). For local tests add `http://localhost:5173/oauth/google/callback` to a non-production client, and note that the dashboard's Vite dev server only proxies `/api` and `/submit`: add `"/oauth": { target: WORKER_DEV, changeOrigin: false }` to `packages/dashboard/vite.config.ts` for that test.
4. Credentials: create an **API key**, restrict it to the Picker API and to the HTTP referrer `https://app.webfreeform.com/*`. Note the **project number** (Project settings).
5. Submit the consent screen for verification with `drive.file`. Explain that the app only writes rows to a spreadsheet the user picks with the Picker, and attach a short screen recording of that flow.
6. Build variables in `.deploy.env`: `WFF_GOOGLE_PICKER_API_KEY`, `WFF_GOOGLE_PROJECT_NUMBER`. `WFF_GOOGLE_CLIENT_ID` and the `GOOGLE_CLIENT_SECRET` secret are reused.
7. After Google approves: `WFF_GOOGLE_SHEETS_ENABLED=true` and deploy. Before approval you can test with consent-screen test users by setting `GOOGLE_SHEETS_ENABLED=true` (plus the Google values) in `.dev.vars`.

When Sheets is available, the dashboard CSP (and only the dashboard's) adds `https://apis.google.com` to `script-src`, `docs.google.com` / `drive.google.com` to `frame-src` and `www.googleapis.com` to `connect-src` for the Picker (`src/server/headers.ts`). The Worker itself only calls `sheets.googleapis.com` and `oauth2.googleapis.com`. Refresh tokens are encrypted with `SECRET_KEY`; access tokens are cached encrypted in KV for less than their lifetime.

### File uploads bucket

`cf deploy` creates the private R2 bucket `webfreeform-uploads` (or `WFF_UPLOADS_BUCKET`). Do not enable public access or an r2.dev URL. A separate user-content domain for downloads (`WFF_FILES_HOST`) is recommended before uploads get heavy use.

### Outbound delivery limits

Deliveries run in the queue consumer: at most 5 targets per submission, retries after 1 min, 5 min, 30 min, 2 h and 12 h (the queue's `maxRetries: 5`), auto-off after 50 consecutive failures with an email to the owner, about 60 deliveries a minute per form and 300 a minute per destination host. The delivery log keeps 90 days (cron).

## 4d. Paid plans (Dodo Payments)

Billing is off (paid plans show "Coming soon") until four Worker secrets exist: `DODO_API_KEY`, `DODO_WEBHOOK_SECRET`,
`DODO_MODE` (`test` or `live`) and `DODO_PRODUCTS`. Put the store's keys in the gitignored `dodo.secrets.env`
(`DODO_TEST_API_KEY`, `DODO_LIVE_API_KEY`), load the Cloudflare token, then:

```sh
node tools/dodo-setup.mjs --mode test --testers usr_...,usr_... --push   # test mode: only these accounts can buy
node tools/dodo-setup.mjs --mode live --push                              # go live: everyone can buy
```

The script is safe to run again. It creates or updates the four products from `src/server/billing/catalog.ts`, the
webhook `https://api.webfreeform.com/hooks/dodo`, and stores the secrets. Test and live mode have separate products,
webhooks and keys. Subscriptions are stored per mode, so test purchases never count once live.

Before going live, also update the pricing page (`src/data/plans.ts`: availability `available`, real buttons), the
Terms (prices, billing, refunds) and the Privacy policy (Dodo Payments as a processor).

## 5. Build

The root build must build the dashboard SPA **first**, into `public/_app/`. The Astro build then ships it as static assets.

```sh
pnpm install --frozen-lockfile
pnpm --filter @webfreeform/dashboard build --base=/_app/ --outDir=../../public/_app --emptyOutDir
./node_modules/.bin/astro build            # mode "production" → .cloudflare/output/
./node_modules/.bin/cf deploy --prebuilt --dry-run
```

How the dashboard is served on `app.<domain>`:

- SPA files live at `/_app/assets/*`. They are served straight from static assets and skip the Worker (`assets.runWorkerFirst` excludes them).
- Every other path on `app.<domain>` (`/`, `/forms/123`, ...) runs the Worker. The Worker returns `/_app/index.html` as the SPA shell with the SPA's CSP (`script-src 'self'`) and `Cache-Control: no-cache`.
- `/api/*` is routed to the dashboard API router. Its responses get `Cache-Control: no-store` and no CORS headers. On hosts other than `app.<domain>`, `/api/*` returns 404.
- `public/_app/` is a build artefact. Add `/public/_app/` to `.gitignore`.

## 6. Migrations

```sh
WFF_D1_ID=<id> ./node_modules/.bin/cf d1 migrations apply "$WFF_D1_ID"
```

- This applies `migrations/*.sql` in order and records them in `d1_migrations`, the same table that local dev uses.
- Always migrate **before** deploying code that needs the new schema.
- Migrations must be additive: add columns or tables, never drop or rename in the same release that stops using them.

## 7. Deploy

From a laptop:

```sh
export CLOUDFLARE_ACCOUNT_ID=... WFF_D1_ID=... WFF_KV_ID=...
node tools/check-site-keys.mjs
./node_modules/.bin/cf deploy --prebuilt --message "manual $(git rev-parse --short HEAD)"
```

`tools/check-site-keys.mjs` reads production D1 and stops if the contact page's form is deleted, paused, blocked or missing, because that build would turn every visitor away. Keys in `WFF_WATCH_FORM_KEYS` only print warnings. `pnpm run deploy` and the GitHub workflow run it for you. In an emergency, `WFF_SKIP_KEY_CHECK=true` deploys without it.

From GitHub: Actions > **Deploy** > Run workflow on `main` (`.github/workflows/deploy.yml`). The workflow refuses any other branch.

Put the three secrets on the `production` **environment** (Settings > Environments > production > Environment secrets). Do not store them as repository secrets: any workflow on any branch can read a repository secret, so anyone who can push a branch could take the Cloudflare token without the environment's approval. If they were added as repository secrets before, add them to the environment and then delete the repository copies.

| Kind | Where | Name | Notes |
|---|---|---|---|
| Secret | `production` environment | `CLOUDFLARE_API_TOKEN` | See the token permissions below |
| Secret | `production` environment | `CLOUDFLARE_ACCOUNT_ID` | |
| Secret | `production` environment | `WFF_D1_ID` | Production D1 ID; migrations need it |
| Variable | Repository | `WFF_KV_ID` | Optional but recommended |
| Variable | Repository | `WFF_SITE_HOST`, `WFF_API_HOST`, `WFF_APP_HOST`, `WFF_MAIL_FROM` | Optional; the defaults suit webfreeform.com |

API token permissions (custom token, scoped to one account and the one zone):

- Account: **Workers Scripts:Edit**, **D1:Edit**, **Workers KV Storage:Edit**, **Queues:Edit**
- Zone: **Workers Routes:Edit**, **DNS:Edit** (custom domains create DNS records), **Zone:Read**

**(verify)** the exact permission set when the first deploy runs. Add only what an error asks for.

Create a GitHub **environment** named `production` with:

- **Required reviewers**, so a deploy needs an approval.
- **Deployment branches and tags: Selected branches**, with only `main`. A run on any other branch then cannot reach the environment or its secrets.

### Custom domains

`domains: [site, api, app]` in production mode attaches all three as Workers Custom Domains on deploy. Cloudflare creates the DNS records and certificates.

- The zone must be active in the same account.
- There must be **no existing DNS record** with the same name. Delete any `A`, `AAAA` or `CNAME` placeholder for `@`, `api` or `app` first.
- `workers.dev` is turned off in production (`workersDev: false`).

## 8. Smoke test (after every deploy)

```sh
API=https://api.webfreeform.com
curl -fsS $API/health                                      # {"ok":true,...,"env":"production"}
curl -s -o /dev/null -w "%{http_code}\n" https://webfreeform.com/          # 200
curl -s -o /dev/null -w "%{http_code}\n" https://app.webfreeform.com/      # 200 (SPA shell)
curl -sI https://webfreeform.com/ | grep -i -E "content-security-policy|strict-transport|x-content-type"
curl -s -XOPTIONS $API/submit -H 'Origin: https://example.org' -H 'Access-Control-Request-Method: POST' -i | grep -i access-control-allow-origin
# A real form you own (create it in the dashboard, verify your own recipient first):
curl -s -XPOST $API/submit -H 'content-type: application/json' -H 'origin: https://example.org' \
  -d '{"access_key":"<your key>","name":"Smoke","email":"you@example.org","message":"post-deploy check"}'
```

Then:

- [ ] The email arrives in your Gmail Primary tab. Under "Show original", SPF, DKIM and DMARC all show **PASS**.
- [ ] A submission containing `casino` is stored as spam and **not** emailed.
- [ ] 25 rapid posts from one IP give `429`. Further posts from that IP get `429` for up to an hour (`blk:ip:<hash>` in KV).
- [ ] Workers > webfreeform > Logs show no errors. Queues > `wff-jobs` backlog drains, and the DLQ is empty.

## 9. Deliverability monitoring (week 1, then monthly)

1. **Gmail Postmaster Tools** (postmaster.google.com): add `notify.webfreeform.com` (and the apex), verify it with the TXT record it gives you, then watch spam rate (keep it under 0.1%, never reach 0.3%), domain reputation and authentication.
2. **Microsoft SNDS / JMRP**: register the sending IPs if Cloudflare exposes them. **(verify)**
3. Read DMARC aggregate reports (`rua`) weekly until you move to `p=quarantine`.
4. Test with mail-tester.com before launch. Aim for 9/10 or better.

## 10. Rollback

- Code: Workers > webfreeform > Deployments > pick the previous version > **Rollback**, or `cf workers deployments create` with the previous version ID.
- Schema: migrations are additive, so rolling back code does not need a schema rollback.
- Emergency stop for email: pause the `wff-jobs` consumer (Queues dashboard). Submissions keep arriving and wait in the queue.

## 11. Limits that apply (approximate; check the current docs)

- Rate limiting binding: counts per Cloudflare location, periods of 10 s or 60 s only.
  - `RL_SUBMIT_IP` is 20/60 s per hashed IP. Going over it leaves a strike for 10 minutes; going over it again in that time blocks the IP for 1 hour in KV.
  - `RL_SUBMIT_KEY` is 120/60 s per access key. Going over it returns 429 with no block.
- KV is eventually consistent. A new IP block can take up to about 60 s to reach other locations.
- Queue: `maxRetries: 5`, with 20 s, 2 min, 15 min, 2 h and 12 h between tries (`JOB_RETRY_DELAYS_S` in `src/server/consumer.ts`), after which messages go to `wff-jobs-dlq`. Nothing consumes the DLQ yet. Inspect it in the dashboard.
