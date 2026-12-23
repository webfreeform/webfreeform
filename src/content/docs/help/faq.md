---
title: WebfreeForm FAQ And Troubleshooting
description: 'The WebfreeForm FAQ: plans, access keys, data, emails and sign-in, plus fixes for errors such as "Invalid access key", 403, 429 and CORS.'
section: Help
order: 2
navTitle: FAQ And Troubleshooting
seoTitle: "WebfreeForm FAQ: Common Questions And Error Fixes"
updated: 2026-12-23
---

This WebfreeForm FAQ answers the questions people ask most before and after connecting their first form, then lists every error message the submit endpoint returns with the usual cause and fix. Error messages are quoted exactly as the API sends them, so you can search this page for the text you see.

## Frequently Asked Questions About WebfreeForm

### What Is WebfreeForm?

A form backend. You point an HTML form's `action` at our submit endpoint, add your access key as a hidden field, and we store each submission and email it to the addresses you have verified. You don't write or run any server code. The source code is open under the AGPL-3.0 licence, so you can also [self-host](/docs/self-hosting/cloudflare) it on your own Cloudflare account.

### Is It Really Free?

Yes. The Free plan has every feature, with fair limits: 500 submissions a month across all your forms, unlimited forms, up to 2 verified recipients per form and 30 days of history. Captchas, spam rules, the AI spam check, file uploads, the autoresponder, integrations, the API and a team of 3 are all included. Pro ($15 a month) and Agency ($39 a month) raise the limits. Self-hosting costs nothing from us, and on your own copy you set the limits. See [pricing](/pricing).

### What Happens After 500 Submissions?

We email you when the account reaches 80% and again at 100%. After that, new submissions are refused with `429` and this message until the 1st of the next month (UTC): `This form has reached its monthly submission limit, so your message was not sent. Please try again next month or contact the site owner another way.` Spam and honeypot hits don't count towards the 500.

### What Counts As A Submission?

Every accepted request to `/submit` that is stored in your Inbox tab. Submissions flagged by the content filter go to the Spam tab and don't count. Honeypot hits and requests refused by a captcha, allowed domains or a rate limit are not stored, so they don't count either.

### Is My Access Key A Secret?

No. It sits in your page's HTML and anyone can read it. It only allows sending to your form. It cannot read submissions or change settings. To stop other sites using it, add [allowed domains](/docs/features/spam-protection#allowed-domains).

### Do I Need JavaScript?

No. A plain HTML form with `method="POST"` works. JavaScript is optional, for staying on the page. See [HTML form to email](/docs/frameworks/plain-js).

### Can I Use It With My Framework?

Yes. Anything that can send an HTTP `POST` from the browser works. There are guides for [React](/docs/frameworks/react), [Next.js](/docs/frameworks/nextjs), [Astro](/docs/frameworks/astro), [Vue](/docs/frameworks/vue), [Nuxt](/docs/frameworks/nuxt), [Svelte](/docs/frameworks/svelte), [Hugo](/docs/frameworks/hugo), [Jekyll](/docs/frameworks/jekyll) and [Eleventy](/docs/frameworks/eleventy).

### Which Captchas Are Supported?

Cloudflare Turnstile, hCaptcha and Google reCAPTCHA v3, on every plan. You pick one per form in its **Spam protection** settings and paste the secret key there; we encrypt it before saving. A honeypot field and a content filter work without any captcha. See [Spam protection](/docs/features/spam-protection).

### What Does The Visitor See After Submitting?

With a plain HTML form, the browser goes to our thank-you page, or to your own page if you set a redirect. With JavaScript and `Accept: application/json`, you get JSON back and decide what to show. A successful response includes `"success": true` and the message `Form submitted successfully`. See [Redirects](/docs/forms/redirects) and [JavaScript form submit](/docs/forms/javascript).

### Can I Send The Notification To Several People?

Yes. Each form can send to up to 2 verified addresses on the Free plan, or 5 on Pro. Every recipient gets their own email, and nobody sees the other addresses.

### Why Can't A Form Field Set The Recipient?

Because then anyone could use your form to send email to anyone. Recipients must confirm their address first. See [Email notifications](/docs/features/email-notifications).

### Who Does Pressing Reply Go To?

The visitor. We set the Reply-To header to the form's `replyto` field if it holds an email address, otherwise to the visitor's `email` field. The notification itself always comes from `notifications@notify.webfreeform.com`; `from_name` changes only the display name. See [Hidden form fields](/docs/forms/reserved-fields).

### Can I Change The Email Subject?

Yes. Set a default subject in the form's settings, or send a hidden `subject` field with each submission. Without either, the subject is `New submission:` followed by the form name, plus the visitor's name if the form has a `name` field.

### How Do I Stop Getting Notifications?

Click the unsubscribe link at the bottom of any notification. It stops notifications to that address from all of the account's forms. To start again, send a new confirmation from **Linked emails** in the dashboard.

### Does It Work With Web3Forms Or Formspree Code?

Web3Forms forms need two edits: the URL and the key. See [Migrating from Web3Forms](/docs/reference/migrating-from-web3forms). Formspree forms also need their underscore field names renamed: see [Migrating from Formspree](/docs/reference/migrating-from-formspree).

### Can I Upload Files?

Yes. Switch on **Accept file uploads** in the form's settings, under **Files and fields**. Each submission can carry up to 5 files and 10 MB in total, and uploads are on every plan, Free included. See [File uploads](/docs/features/file-uploads).

### Where Is My Data Stored, And For How Long?

On Cloudflare's network, in a D1 database. On the Free plan, submissions are kept for 30 days and spam for 7 days, then deleted automatically. Pro and Agency keep submissions for 1 year. If you need full control, [self-host](/docs/self-hosting/cloudflare). The [data handling reference](/docs/help/security-privacy) lists exactly what we store.

### Can I Keep Submissions For Less Time?

Yes. Each form has a **Data retention** setting with periods from 7 days up to your plan's limit. A shorter period suits forms that collect personal details you only need until you have replied.

### Can I Export My Submissions?

Yes. Every form can be exported as CSV from the dashboard, on every plan, for either the Inbox or the Spam tab. Export anything you want to keep before its retention period ends.

### Does WebfreeForm Add Cookies Or Scripts To My Site?

No. You post a plain HTML form and load nothing from us, and the submit endpoint neither reads nor sets cookies. A captcha, if you add one, loads its provider's script. The [cookie policy](/legal/cookies) lists the cookies our own dashboard uses.

### Does WebfreeForm Add A Link To My Site?

The example forms on the Setup tab and in the quick start end with a small "Form by WebfreeForm" link. It is ordinary HTML in the code you paste, marked `nofollow`, and the form works without it. We don't add it to pages that are already live, so forms you set up earlier stay as they are.

### How Do I Sign In?

With a one-time link sent to your email address, or with Google. There are no passwords. Sign-in links expire after 15 minutes.

### Can I Post From A Server Or With `curl`?

Yes, unless the form has allowed domains. Requests from servers and `curl` carry no `Origin` or `Referer` header, so a form with allowed domains refuses them until you turn on **Allow server-side posts** in its settings.

### Are Webhooks Or An API For Reading Submissions Available?

Yes. Each form can send submissions to a [webhook](/docs/features/webhooks), [Slack](/docs/integrations/slack), [Discord](/docs/integrations/discord) or [Google Sheets](/docs/integrations/google-sheets), and [Telegram](/docs/integrations/telegram) is coming soon. To read submissions from your own code, use the [submissions API](/docs/reference/submissions-api) or the [MCP server](/docs/reference/mcp-server). All of them are on the Free plan.

### Is The Google Sheets Integration Free?

Yes. On WebfreeForm it is on the Free plan and built in, so you don't need Zapier. As of 13 December 2026, Web3Forms, Formspree, Forminit, Basin, Formspark and Static Forms put Google Sheets on a paid plan. See the [comparison table with sources](/docs/integrations/google-sheets#google-sheets-on-other-form-backends).

### How Do I Delete My Account?

Under **Security** in your account settings. It takes effect at once: your forms stop accepting submissions and you are signed out everywhere. The [privacy policy](/legal/privacy) explains what happens to the data afterwards.

## Troubleshooting WebfreeForm Errors

Each submission passes a series of checks before it is stored, and each check has its own error message. The rate limit comes first, then the access key, allowed domains, the honeypot, the monthly limit, the captcha and the content filter. The order explains why fixing one error can reveal the next: a request with a wrong key never reaches the captcha check, so a captcha problem only shows up once the key is right.

<figure class="wff-figure"><img src="/images/docs/help/faq/form-backend-faq-submit-checks-1600.webp" srcset="/images/docs/help/faq/form-backend-faq-submit-checks-800.webp 800w, /images/docs/help/faq/form-backend-faq-submit-checks-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="WebfreeForm troubleshooting diagram: the seven submit checks in order, from rate limit to content filter, before a submission is stored" width="1600" height="900" loading="lazy" decoding="async"><figcaption>The seven checks a submission passes, in order. A request that fails one never reaches the next.</figcaption></figure>

### "Missing access_key"

The request had no key. Check that the hidden input is inside the `<form>` element and is named exactly `access_key`. When sending JSON, include `access_key` in the object.

### "Invalid access key"

The key is not a valid UUID, or no form uses it. Copy it again from the form's **Setup** page and check for stray spaces or a missing character. Capital letters are fine. If you replaced the form with a new one, use the new form's key.

### "This form was deleted"

Someone deleted the form behind this key. For 30 days you can restore it under **Forms > Recently deleted**, and it comes back with the same access key, so the page needs no change. While it stays deleted, we email the owner when a website still sends it messages: at most three emails, no more than one a day.

You get the same answer when the owner asked to delete their whole account. Signing in again within 30 days restores the account, and its forms work again.

After 30 days the form is removed for good and the answer changes to "This form was deleted for good". The page then needs the key of a new form.

### "The form has no fields to send"

Only reserved fields arrived. Usually your inputs are missing `name` attributes, or they sit outside the `<form>` element.

### "This form is not accepting submissions right now"

The form is paused, or it was blocked for abuse. Resume it in the form settings. If you think it was blocked by mistake, [contact us](/contact).

### "This website is not allowed to use this form"

The form has allowed domains, and the page that sent the form is not on the list. Add the domain in the form's **Allowed domains** settings. `example.com` also covers `www.example.com`; use `*.example.com` for other subdomains.

### "This form only accepts submissions from its allowed websites"

The form has allowed domains and the request carried no `Origin` or `Referer`. That happens with `curl`, server-side code and some privacy tools. Post from the browser, or turn on **Allow server-side posts**.

### "Captcha verification failed"

The form has a captcha turned on and the token was missing, already used or invalid. Check that the widget sits inside the `<form>`, that the site key and secret come from the same widget, and reset the widget after each JavaScript submission. See [Cloudflare Turnstile](/docs/features/turnstile#troubleshooting).

### "Captcha is enabled for this form but not set up correctly"

The secret key saved for the form can't be used. Paste it again in the form's **Spam protection** settings.

### "Too many requests"

A rate limit tripped: 20 submissions a minute from one IP address, or 120 a minute for one access key. `Retry-After` in the response says how many seconds to wait. An IP that goes over its limit again within 10 minutes is blocked for an hour, which usually means a script or test loop is resubmitting. See [rate limits](/docs/reference/submit-api#rate-limits-and-the-monthly-limit).

### "This form has reached its monthly submission limit"

The account used its monthly submissions. See [What happens after 500 submissions?](#what-happens-after-500-submissions)

### "Unsupported content type"

Send `application/x-www-form-urlencoded`, `multipart/form-data` or `application/json`. With `fetch`, either pass a `FormData` object (and no `Content-Type` header) or set `Content-Type: application/json` with a JSON string body.

### `fetch` Returns HTML Instead Of JSON

You sent `FormData` without `Accept: application/json`, so we answered with a redirect and `fetch` followed it. Add the header.

### A Field Is Missing From The Email

- Check that the input has a `name`.
- Unticked checkboxes are not sent by browsers.
- File inputs are ignored for now.
- Reserved names such as `subject` or `redirect` are used as settings, not shown as content.

### Only One Checkbox Value Arrives

If you build the body with `Object.fromEntries(new FormData(form))`, only the last value of repeated fields is kept. Send the `FormData` object directly, or collect the values into an array.

### My Redirect Is Ignored

The `redirect` URL must be a full `https://` URL on the same host as the page with the form. `www.example.com` and `example.com` count as different hosts here. See [Redirects](/docs/forms/redirects). A redirect saved in the form's settings always works.

### Submission Is In The Dashboard But No Email

- Look in the Spam tab: flagged submissions are never emailed.
- Check your junk folder and mark the message as "Not spam".
- In **Linked emails**, make sure the recipient is verified and has not unsubscribed or bounced, and that it is picked in the form's **Email notifications** settings.

[Contact form emails going to spam](/docs/help/emails-in-spam) goes through each step.

### Nothing In The Dashboard At All

- Open the browser's developer tools, then the Network tab, submit again and look at the response from `/submit`.
- If the response was a success but nothing was stored, the honeypot probably fired: make sure the `botcheck` field is hidden and empty, and that no browser extension or autofill ticks it.
- Form setting changes can take up to a minute to apply.

### CORS Errors In The Console

The endpoint allows every origin. A CORS error usually means the request failed before reaching us (a typo in the URL, or an ad blocker), or that `credentials: "include"` was set. Remove that option.

Still stuck? [Contact us](/contact) with the request and the response you got.
