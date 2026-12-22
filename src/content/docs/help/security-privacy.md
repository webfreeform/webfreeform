---
title: Form Data Handling Reference
description: 'How WebfreeForm handles form data: every field stored with a submission, retention periods, deletion, Cloudflare processing and GDPR notes.'
section: Help
order: 3
seoTitle: "Form Data Handling And Retention Reference | WebfreeForm"
updated: 2026-12-20
---

This page explains form data handling on the hosted WebfreeForm service: what we store when someone submits your form, how long we keep it, who can see it and how it is deleted. Your forms collect other people's data, so we collect as little as we can and protect what we keep. For a shorter overview, see [Security](/security); for the legal wording, see the [privacy policy](/legal/privacy).

## What We Store With Each Submission

When a visitor submits your form, we save one record. These are its parts, in plain words.

| Data | Where it comes from | Why we keep it |
|---|---|---|
| The fields your form sent (without reserved fields) | Your form's inputs | That is the submission. |
| Visitor's email address | The `email` field, if it holds a valid address | Reply-To on the notification, and search in the dashboard. |
| Visitor's name | The `name` field, if present | The list view and the default email subject. |
| Subject, sender name and reply-to overrides | The reserved `subject`, `from_name` and `replyto` fields | So the notification uses them. |
| Time of submission | Our clock | Sorting, history and working out when it expires. |
| Expiry time | Your form's or plan's retention period | So the clean-up job knows when to delete it. |
| The page it came from (`Origin` or `Referer`) | The browser's request headers | So you know which site or page sent it. |
| Browser user agent (first 300 characters) | The browser's request headers | Helps you spot bots and troubleshoot. |
| Country, as reported by Cloudflare | Cloudflare's network | Rough context, never a precise location. |
| A keyed hash of the sender's IP address | The connection, hashed before saving | Rate limits and abuse blocks. |
| Spam flag and reason | Our content filter | So you can review the Spam tab. |
| Where the visitor came from: UTM tags and the referring page (origin and path only) | The reserved `_utm_*` and `_referrer` fields, which our client script fills in unless you turn it off | The Insights card and the open submission. |
| Read, starred and archived marks, notes and lead status | You and your team, in the dashboard | Your own tidying and follow-up. |

Reserved fields such as `access_key`, `botcheck`, `redirect` and the captcha response are used as settings and then dropped. They are not shown as content. For every email sent, we also keep a small delivery record (which recipient, and whether it was sent), and it is deleted together with the submission.

We also keep a short list per form of the websites that use it: each site's domain name, how many messages it sent, how many were turned away, and the dates of the first and last one. It holds nothing about individual visitors and is deleted with the form. You can see it under [Where this form is used](/docs/features/dashboard#where-a-form-is-used).

### A Worked Example

Say someone fills in a contact form with three inputs: name, email and message. We store those three values, the time, the page address (for example `https://example.com/contact`), their browser's user agent, a country code such as `GB`, and a hash of their IP address. On the Free plan, the record is deleted 30 days later. The form's verified recipients get one email each with the three values, and the account holder can read the record in the dashboard until it expires. Nobody else can see it.

## What We Do Not Collect

- No raw IP addresses. Each submission keeps a keyed hash of the IP (HMAC-SHA256 with a secret only the server holds), used for rate limits and abuse blocks. It can't be turned back into an address without that secret, and it is never shown in the dashboard or emails.
- No tracking. We add no analytics scripts, cookies or pixels to your form, and notification emails contain no tracking pixels or click tracking.
- No scripts from us on your site. You post a plain HTML form and load nothing from WebfreeForm. A captcha, if you add one, loads its provider's script.
- No AI training. The [AI spam check](/docs/features/spam-rules#ai-spam-check) sends the subject and field values of a submission to Jev by TypeSafe through OpenRouter, with zero data retention, so the text is not stored after the answer or used to train models. It never sends the IP address or browser details. You can turn the check off per form.
- Nothing from submissions that never reach us. A honeypot hit is answered with a normal success response and stored nowhere. A submission refused by a captcha, allowed domains, a rate limit or the monthly limit is not stored either.

## Form Data Retention And Deletion

On the Free plan, submissions are kept for 30 days and spam for 7 days. Paid plans (Pro and Agency) keep submissions for 1 year, or forever if a form chooses it. The plan's period is also the longest a form can choose: under **Data retention** in a form's settings you can pick a shorter period, such as 7 days, but never a longer one.

<figure class="wff-figure"><img src="/images/docs/help/security-privacy/form-submission-data-lifecycle-1600.webp" srcset="/images/docs/help/security-privacy/form-submission-data-lifecycle-800.webp 800w, /images/docs/help/security-privacy/form-submission-data-lifecycle-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Form data lifecycle: a submission is submitted, stored, emailed, then deleted after 30 days on the Free plan" width="1600" height="900" loading="lazy" decoding="async"><figcaption>A Free plan submission from arrival to deletion: stored, emailed, then deleted after 30 days.</figcaption></figure>

Expired submissions are removed by a job that runs every five minutes, in batches, so a submission disappears shortly after its period ends. Deleting a submission in the dashboard removes it permanently. A deleted form can be restored for 30 days, then the form and its submissions are removed permanently.

Some copies live for a short time outside the main table:

- A submission waits in a Cloudflare queue until it is saved and emailed. If delivery keeps failing, the job can stay in a failed-jobs queue for up to 4 days before it is discarded.
- Our database keeps a point-in-time recovery history for 30 days (Cloudflare D1 Time Travel). Deleted data can remain in that history for up to 30 days.
- Cloudflare keeps our Worker logs for up to 7 days. They can include request details such as IP addresses; we strip query strings.
- Copies already emailed live in your recipients' mailboxes. Deleting a submission in the dashboard does not unsend an email.

## Who Can See Submissions

- You, signed in to the account that owns the form.
- The form's verified recipients, by email. Each one confirmed their address first and can unsubscribe with one click.
- Cloudflare's systems, which run the service and store the data (see below).

If you invite people to your team, they see your forms too: admins manage forms, settings and integrations, and members read submissions. Nobody else in your company sees a form's dashboard unless you invite them.

## Who Processes Form Data

Everything runs on Cloudflare: Workers for the code, D1 for the database, KV for caching, Queues for delivery, Email Sending for notifications, and Cloudflare's rate limiting and logs. Two other providers are involved only in specific cases. Google handles sign-in if you choose "Sign in with Google". If you turn on a captcha, the provider you picked (Cloudflare Turnstile, hCaptcha or Google reCAPTCHA) receives the captcha token and the visitor's IP address to check it, and we don't keep the IP afterwards.

We haven't restricted storage to a region, so data may be processed in any country where Cloudflare operates. The [privacy policy](/legal/privacy) has the full list.

## GDPR And Your Contact Form

If you run a contact form for visitors in the UK or EU, data protection law usually treats you as the one deciding why the data is collected. We store and deliver submissions on your instructions. In practice that leaves a few things on your side:

- Tell visitors what the form collects and why, usually in your own privacy notice, and link to it near the form.
- Only ask for what you need. Every field you add is stored for the whole retention period.
- Pick a retention period that fits. A shorter **Data retention** setting means less personal data sitting around.
- Answer requests from visitors. You can find a submission with dashboard search, export it as CSV and delete it.

We can't tell you whether your form is compliant, because that depends on your site and what you do with the data. This page lists the facts you will need to answer the question.

## How Email Is Protected

- Notifications go only to addresses that confirmed they want them, and every notification has a one-click unsubscribe link. See [Email notifications](/docs/features/email-notifications).
- Every value is escaped before it goes into an email or the dashboard, so code typed into a form is shown as text and never runs.
- Line breaks are stripped from the subject and sender name, so form values cannot inject email headers.

## Accounts

- Sign-in uses one-time email links instead of passwords, so there is no password to leak or reuse.
- Sign-in link tokens are stored only as hashes.
- Session cookies are `HttpOnly`, `Secure` and `SameSite=Lax`.
- Captcha secret keys are encrypted at rest (AES-GCM) and can't be read back from the dashboard.

## Your Access Key

The access key is public by design. It lets someone send to your form, nothing more. To keep other sites from using it, add [allowed domains](/docs/features/spam-protection#allowed-domains). If it is being abused, pause the form or create a new one and update your site.

## Self-Hosting

On a [self-hosted](/docs/self-hosting/cloudflare) instance, all data stays in your own Cloudflare account and you set the retention periods.

## Common Questions

### Can I Get A Visitor's Submission Deleted Before It Expires?

Yes. The form owner can delete any submission from the dashboard at any time. Visitors should ask the website owner, who controls the form. If they can't reach the owner, they can [contact us](/contact).

### Is My Submission Text Checked Automatically?

Yes, if the form's content filter is on. It looks for more than three links and a short list of spam phrases, and flags matches as spam. Flagged submissions go to the Spam tab and are not emailed.

### Is Form Data Encrypted?

Traffic to the service uses HTTPS, and browsers are told to keep using it. On top of that, we encrypt captcha secret keys and Google sign-in tokens ourselves before storing them.

## Reporting A Vulnerability Or Abuse

If you find a security issue, report it privately through the [contact form](/contact?topic=security) with the topic set to Security issue. To report a form being used for abuse, use the [report page](/report). The [privacy policy](/legal/privacy) covers the legal side.
