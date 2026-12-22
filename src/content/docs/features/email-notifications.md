---
title: Form Submission Email Notifications
description: How WebfreeForm sends a form submission email notification to each verified recipient, what it contains, how replies and unsubscribing work, and fixes.
section: Features
order: 3
navTitle: Email Notifications
seoTitle: "Form Submission Email Notifications | WebfreeForm"
updated: 2026-12-14
---

Every accepted submission becomes a form submission email notification, sent to the people you chose for that form. This page covers who can receive those emails, what is in them, how replies and unsubscribing work, and what to check when one doesn't arrive.

## How Form To Email Notifications Work

- Notifications go only to verified addresses you picked for the form, up to 2 per form on Free and 5 on Pro.
- Each recipient gets their own email. Mark an address as Cc to list it on every copy, or Bcc to keep it hidden.
- Reply to a notification and your answer goes to the visitor, or to a fixed reply-to address you set.
- Spam is never emailed. It waits in your dashboard's Spam tab.
- Each recipient can get only the submissions that match a rule, and can get one daily digest instead of an email per submission.
- Every notification has a one-click unsubscribe link.

Behind the scenes there are three steps. The submit endpoint checks the submission and puts it on a queue, and only then answers the visitor with a success response. A background worker takes it off the queue, stores it in your dashboard and creates one email job per recipient. Each email job checks that its recipient may still receive mail, builds the message and hands it to Cloudflare Email Sending.

<figure class="wff-figure"><img src="/images/docs/features/email-notifications/email-notification-delivery-flow-1600.webp" srcset="/images/docs/features/email-notifications/email-notification-delivery-flow-800.webp 800w, /images/docs/features/email-notifications/email-notification-delivery-flow-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Form submission email notification flow: a submission goes onto a queue, then one email is sent to each verified recipient" width="1600" height="900" loading="lazy" decoding="async"><figcaption>One submission becomes one queued job, then one separate email per verified recipient.</figcaption></figure>

## Choosing Who Gets The Emails

Recipients are set per form, in **Settings**, then **Email notifications**. When you create a form you pick at least one address, and you can change the list at any time. The Free plan allows up to 2 recipients on each form and Pro allows 5, and every form can have a different set.

A common setup for a small business is the owner's address on every form, plus a sales inbox on the quote form and a support inbox on the help form. Because each form has its own list, nobody receives submissions they don't need.

## Verified Recipients Only

An address receives notifications only after its owner has clicked a confirmation link. The email you sign up with counts as verified. To add more:

1. Open **Linked emails** in the dashboard sidebar and choose **Add an email**.
2. We send that address a confirmation link, valid for 24 hours.
3. The address shows as **Pending** until someone clicks the link, then **Verified**.
4. Open the form's **Email notifications** settings and tick the new address.

You can send the link again from the same page, once every 10 minutes, and an account can send up to 10 confirmation emails a day. If the link expires, send a new one.

We re-check each recipient right before every send. An address that unsubscribes, bounces or is removed stops receiving mail at once, even for submissions already in the queue.

A visitor can never make us email an address of their choosing. No form field adds a stranger as a recipient. The [`ccemail` field](#the-ccemail-field) only reaches addresses already verified on your account.

All hosted forms send from one domain and share its reputation. If anyone could make the service email strangers, it would be abused for spam, and every form's notifications would start landing in junk. Keeping every recipient opted in gives each form's notifications the best chance of reaching the inbox.

## One Email Per Recipient

If a form has three recipients, we send three separate emails, one to each address. Each copy has its own unsubscribe link, and a bouncing address can't affect delivery to the others.

### Cc And Bcc

Once a form has two or more recipients, each one gets a **Send as** choice in **Email notifications**: To, Cc or Bcc. At least one address must stay on To.

- **To** and **Cc** addresses get the same email. Every copy has a "Copied to" line listing the Cc addresses, so everyone can see who else has it.
- **Bcc** addresses get the same email too, but they never appear on any copy.

Every address still gets its own separate message, so the email's Cc header stays empty. Our mail provider would send a real copy to every address in that header, which would mean duplicates and no per-person unsubscribe link.

### The `ccemail` Field

Switch on **Allow the `ccemail` field** in **Email notifications** and a submission can add more of your own addresses for that one message:

```html
<input type="hidden" name="ccemail" value="sales@example.com, billing@example.com" />
```

We only send to addresses that are verified linked emails on your account and can receive mail. Anything else is dropped without an error, so a visitor can't turn your form into a way to email strangers. Up to 5 addresses are read, separated by commas, semicolons or spaces. They are listed on the "Copied to" line like Cc recipients.

## Send Each Submission To The Right Person

Each recipient of a form can have one condition. A recipient with a condition only gets the submissions that match it. A recipient without one gets every submission, which is how every form starts.

Once a form has two or more recipients, each one shows **Only when…** under **Who gets what** in **Email notifications**. Pick a field, an operator and, where needed, a value:

| Operator | Matches when the field |
|---|---|
| is | equals the value |
| is not | is anything other than the value, including empty |
| contains | includes the value anywhere |
| is empty | is missing or blank |
| is not empty | has any value |

Matching ignores upper and lower case and spaces at either end, so "Sales" matches "sales ". The field list shows names from your recent submissions, and you can type any other name. A field name is matched exactly first, then ignoring case.

A typical setup routes by a dropdown on the form:

```text
sales@example.com     Only when  department  is  Sales
support@example.com   Only when  department  is  Support
owner@example.com     (no condition, gets everything)
```

### When No Rule Matches

If no recipient matches, every recipient on **To** gets the submission, whatever their condition, so it is never emailed to nobody. If the form has no deliverable To address left, every recipient gets it. With the setup above, a submission with department "Billing" goes to the owner, who has no condition. Without the owner, it would go to both sales and support, since both are on To.

Cc and Bcc recipients follow the same rules. The "Copied to" line only lists Cc addresses that received that submission. Addresses added with the `ccemail` field are outside the rules and always get their copy.

## Get A Daily Digest Instead

Each recipient can get submissions **Instant** (one email per submission, the default) or as a **Daily digest**. Choose it next to the address under **Who gets what**.

A daily recipient gets one email a day listing the new submissions routed to them, and no separate email for each one. The digest:

- goes out once a day at the form's **Daily digest time**, 08:00 UTC unless you pick another hour,
- covers the submissions since the previous digest, so changing the hour never repeats or skips one,
- shows the time and the first four filled-in fields of each submission, with readable labels and a link to open it in the dashboard,
- lists up to 200 submissions, then says how many more there are with a link to the form's inbox,
- is not sent at all on a day with no new submissions,
- has the same unsubscribe link and headers as every other notification.

Spam is never listed. Routing rules apply to the digest as well, including the fallback when no rule matches. If you switch someone from Instant to Daily during the day, submissions they already got by email are left out of their next digest.

If sending fails for a moment, the digest is retried later, and it is never sent twice.

## What A Submission Email Looks Like

| Part | Value |
|---|---|
| From | The `from_name` field, else the form's **From name**, else `<form name> via WebfreeForm`, with our address `notifications@notify.webfreeform.com`. |
| Reply-To | The `replyto` field, else the form's **Reply-to address**, else the visitor's `email` field. The first one that holds a single valid address wins. |
| Subject | The `subject` field, else the form's **Subject**, else `New submission: <form name> from <name>`. Values from `{field:name}` tokens are filled in. Test submissions from the dashboard start with `[Test]`. |
| Inbox preview | The visitor's name, email and the first line of their message, so you can tell submissions apart before opening them. |
| Header | The form name, when the submission arrived (in UTC) and a short ID, the last 8 characters of the submission ID. |
| Body | The form's intro text, if set, then every filled-in field with a readable label. Files appear as download links. |
| Actions | **Reply** (writes to the visitor's email, when it is valid), **View in dashboard** and **Mark as spam**. |
| Footer | The visitor's IP address when **Show visitor IP** is on, the Cc list, a line saying why you got the email, and a one-click unsubscribe link for that recipient. |

The email has a plain-text part and, except with the Plain text template, a simple HTML part with no tracking pixels or click tracking. Our templates have no images; a [custom template](#use-your-own-email-template) may show your own. Every value is escaped, so HTML or scripts typed into your form appear as plain text and can't run in your mail client. Line breaks in the subject and sender name are removed, so a visitor can't use them to add email headers. The field names are in the [field reference](/docs/forms/reserved-fields).

### Readable Field Labels

Field names are turned into labels in the email: `pickup_date` shows as "Pickup date", `firstName` as "First name" and `contact-email` as "Contact email". A name that already reads well, such as "Full Name", is shown as you wrote it. The HTML part and the plain-text part use the same labels. The dashboard, exports and the API keep the field names exactly as your form sent them.

### Empty Fields

Fields the visitor left blank are left out of the email, so long forms stay short. To list them anyway, switch on **Show empty fields in emails** in **Email notifications**. The dashboard always shows every field.

### Reply, View And Mark As Spam

Each notification ends with up to three links:

- **Reply** opens a new email to the visitor with the subject `Re: <subject>`. It only appears when the submission has a valid email address (the `replyto` field or the `email` field).
- **View in dashboard** opens the submission in your inbox.
- **Mark as spam** opens the same submission with the **Mark as spam** button ready. Nothing changes until you press it, so a mail scanner that follows links can't move your submissions.

The dashboard links need the dashboard to be set up on your server. Hosted forms always have them.

### Where It Was Sent From

Switch on **Show where it was sent from** in **Email notifications** to add a small "Context" block under the fields: the site the form was sent from, plus the page, referrer and UTM tags when we have them. It is off by default. These values come from the visitor's browser, so they are shown as plain text and never as links.

### Headers For Mail Filters

Every notification carries two headers you can filter on in your mail app or help desk:

```text
X-WebfreeForm-Form-ID: frm_...
X-WebfreeForm-Submission-ID: sub_...
```

### Setting The Subject And Sender Name

There are two places to set these. In the form's **Email notifications** settings, **Subject** is used whenever the form doesn't send its own, and **From name** is the sender name your mail app shows. The address itself is always ours.

To vary the subject per form on the page, add hidden fields:

```html
<input type="hidden" name="subject" value="New quote request" />
<input type="hidden" name="from_name" value="Acme website" />
```

A subject is cut to 150 characters after tokens are filled in, and a sender name to 80. A useful pattern is a fixed sender name such as your site's name, so you can filter or label these emails in your mail app.

### Values From The Submission In The Subject And Intro

The form's **Subject** and **Intro text** can include values from the submission. Write `{field:` followed by the field name and `}`:

```text
Subject:    New {field:topic} request from {field:name}
Intro text: {field:name} sent this from the pricing page.
```

A missing field becomes empty text. Filled-in values are flattened to one line, and in the HTML part every value is escaped, so a visitor can't add links, markup or extra headers through them. Intro text is plain text, up to 500 characters.

### Email Templates

Pick a layout in **Email notifications**, then **Template**. Every template uses the same fields and footer:

| Template | Layout |
|---|---|
| Table | Labels and values side by side. The default. |
| Minimal | Each value under its label. |
| Compact | Small, tight rows, handy for long forms. |
| Plain text | No HTML part at all. Good for mail filters and help desks. |
| Custom HTML | Your own HTML. See [Use Your Own Email Template](#use-your-own-email-template). |

### Grouping Emails In One Thread

With **Group emails in one thread** on, every notification for the form refers back to the same thread, so most mail apps file them together. Gmail also needs the subject to match, so with grouping on the default subject leaves out the sender's name. Use a fixed **Subject** if your form sends its own `subject` field.

With grouping off (the default), every subject ends with a short reference such as `#8X324C`, taken from the submission ID. That stops Gmail from folding different submissions into one conversation, and gives you a handle to search for.

### Showing The Visitor's IP Address

**Show visitor IP** is off by default. When you switch it on, we store the IP address of each new submission and show it in the email footer and in the dashboard. Submissions received while it was off never have one. An IP address is personal data in many countries, so only switch it on if you need it, for example to spot repeat abuse.

### Files In The Email

When a form [accepts file uploads](/docs/features/file-uploads), the email lists each file with its name, size and a download link. Files are never attached. Links are signed and stop working after 7 days; the files stay in your dashboard for as long as the submission is kept.

### Replying To The Visitor

Most contact forms have an `email` field. When it holds a valid address, the notification's Reply-To is set to it, so pressing Reply in Gmail, Outlook or Apple Mail writes straight to the visitor.

To send every reply somewhere else, such as a shared sales inbox, set **Reply-to address** in **Email notifications**. A `replyto` field in the submission still wins over it. If none of the three holds a valid address, the email has no Reply-To, so pressing Reply would address our notifications sender.

## Use Your Own Email Template

Choose **Custom HTML** under **Template** to write the email body yourself. The editor starts with a simple example and shows a live preview filled with sample data. A template can be up to 20 KB.

Add values from the submission with these tokens:

| Token | Becomes |
|---|---|
| `{{form_name}}` | The form's name. |
| `{{submitted_at}}` | The date and time of the submission, in UTC. |
| `{{field:NAME}}` | The value of one field, for example `{{field:email}}`. A missing field becomes empty text. |
| `{{fields_table}}` | Every filled-in field in a two-column table, like the Table template. Empty fields are listed only when **Show empty fields in emails** is on. |
| `{{dashboard_link}}` | A link to the submission in your dashboard. Use it in `href`. |

```html
<h2 style="margin:0 0 12px">New message on {{form_name}}</h2>
<p>From {{field:name}} ({{field:email}}) at {{submitted_at}}.</p>
{{fields_table}}
<p><a href="{{dashboard_link}}">Open in the dashboard</a></p>
```

Every value is escaped, so a visitor can't add markup or links through a form field. A link built from a field value still has to pass the link check below.

Your HTML is cleaned when you save it and again before every email is sent. What stays:

- Common layout tags such as `p`, `div`, `span`, `h1` to `h6`, `table`, `img`, `a`, lists and text styles.
- Inline `style` attributes. Rules that load files or move content, such as `url()`, `@import` and `position`, are removed.
- Links that start with `https://` or `mailto:`, and images that start with `https://`.

What is removed: `<script>`, `<style>`, `<iframe>`, `<object>`, `<embed>`, `<form>`, `<link>`, `<meta>`, `<base>`, `<svg>`, comments, event attributes such as `onclick`, and `javascript:` or `data:` links. Use inline styles, since `<style>` blocks are removed.

These stay the same whatever you write:

- The plain-text part is built from the fields, as with every other template.
- The files list, the action links and our footer come after your HTML: the submission time and short ID, why you got the email and the unsubscribe link. They can't be removed or hidden, and tags you leave open are closed before them.
- The subject still comes from the `subject` field or the form's **Subject**.
- Custom templates are for notifications to your own verified recipients only. They are never sent to visitors, and daily digests use our standard layout.

## Unsubscribing

Each notification carries a link to stop notifications for that address, plus the `List-Unsubscribe` and `List-Unsubscribe-Post` headers, so mail apps that show an unsubscribe button handle it in one click.

Unsubscribing stops notifications to that address from every form on the account. The dashboard then shows the address as unsubscribed. To start again, send a new confirmation from **Linked emails** and click the link.

If a colleague clicked unsubscribe by mistake, they won't get notifications until the address is confirmed again. The submissions are still in the dashboard.

## Delivery And Retries

Submissions are queued the moment they arrive, and the success response is only sent once the submission is safely queued. The email usually follows within seconds.

If the mail system has a temporary problem, we try again after 20 seconds, 2 minutes, 15 minutes, 2 hours and 12 hours. When Cloudflare reports an address as suppressed because it bounced or complained before, we mark it as bounced and stop sending to it, so one bad address doesn't keep failing. Problems on our side, such as a sending limit, are retried and never mark your address as bounced.

## What Is Not Emailed

Some submissions are stored without an email, or not at all:

- Submissions the content filter flags go to the Spam tab and are never emailed, even if you later mark them as Not spam.
- Submissions that fill the honeypot field are dropped silently and not stored.
- A submission to a paused form is rejected, so nothing is stored or sent.
- Once the monthly limit is reached, new submissions are rejected with `429` until the 1st of the next month (UTC).

## Not Seeing Emails?

1. Check the dashboard. If the submission is there, delivery is the issue; if it is not, see [FAQ and troubleshooting](/docs/help/faq).
2. Check the submission isn't in the Spam tab.
3. Open **Linked emails** and check the address is Verified and not marked as bounced or unsubscribed.
4. Look in your spam or junk folder and mark the message as "Not spam".
5. Add `notifications@notify.webfreeform.com` to your contacts.
6. If you use a company mail filter, ask your admin to allow `notify.webfreeform.com`.

[Contact form emails going to spam](/docs/help/emails-in-spam) covers each of these in detail, with steps for Gmail, Outlook and company filters.

## Autoresponder

A form can also send a short confirmation to the visitor. It is the one email that goes to an address nobody verified, so it has its own rules: a captcha must be on, it is never sent for spam, and each address gets at most one a day from a form. See [Autoresponder](/docs/features/autoresponder).

## Questions About Notification Emails

### Can I Send Notifications To A Slack Channel Or A Webhook Instead?

Yes, alongside the email. Add a [webhook](/docs/features/webhooks), [Slack](/docs/integrations/slack) or [Discord](/docs/integrations/discord) in the form's **Integrations** tab. Emails still go to your verified recipients as well.

### Do Notifications Count Towards My Monthly Limit?

The limit counts submissions, not emails. A submission sent to two recipients counts once. Spam doesn't count at all.

### Can I Attach Files To The Notification?

Files are never attached. When a form [accepts file uploads](/docs/features/file-uploads), the email has a signed download link for each file instead, valid for 7 days.

### Can A Submission Be Lost If No Routing Rule Matches?

No. When no recipient's condition matches, every recipient on To gets it, and it is always stored in your dashboard.

### Do Cc And Bcc Recipients Count Towards The Recipient Limit?

Yes. To, Cc and Bcc are all recipients of the form. Addresses added by the `ccemail` field don't count, but they must be verified linked emails on your account.

## Related

- [Form submissions dashboard](/docs/features/dashboard)
- [Field reference](/docs/forms/reserved-fields) for `subject`, `from_name`, `replyto` and `ccemail`.
- [Autoresponder](/docs/features/autoresponder)
- [Contact form emails going to spam](/docs/help/emails-in-spam)
