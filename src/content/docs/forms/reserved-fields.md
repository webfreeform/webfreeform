---
title: Hidden Form Fields Reference
description: "Every hidden form field WebfreeForm reads, with examples: the access key, form subject line, Reply-To, sender name, redirect, honeypot, captcha and UTM source fields."
section: Building forms
order: 2
navTitle: Field Reference
seoTitle: "Hidden Form Fields: Subject, Reply-To And More | WebfreeForm"
updated: 2026-12-14
---

Hidden form fields let you control how a submission is handled without showing anything to the visitor. With WebfreeForm, a handful of field names are reserved: they set the access key, the email subject line, the Reply-To address, the sender name, the redirect target, the honeypot, the captcha token and where the visitor came from. Reserved fields are removed from the submission content, so they never show up as rows in your email or dashboard.

Removal ignores case, but the value is only read from the lowercase spelling shown here. A field called `Subject` with a capital S is removed and then ignored, so stick to lowercase.

The names match the ones Web3Forms uses, so most existing forms keep working after you switch. Every field marked Available works on every plan, including Free.

## Summary

| Field | Status | Purpose |
|---|---|---|
| `access_key` | Available | Your form's access key. Required (or put it in the URL). |
| `apikey` | Available | Alias for `access_key`. |
| `subject` | Available | Subject line of the notification email. |
| `from_name` | Available | Sender name shown in the notification. |
| `replyto` | Available | Reply-To address of the notification. |
| `redirect` | Available | Where to send the visitor after a normal HTML post. |
| `botcheck` | Available | Honeypot field for catching bots. |
| `cf-turnstile-response` | Available | Cloudflare Turnstile token. |
| `h-captcha-response` | Available | hCaptcha token. |
| `g-recaptcha-response`, `recaptcha_response` | Available | reCAPTCHA v3 token. |
| `ccemail` | Available | Copies the notification to more of your verified linked emails. Off until you switch it on per form. |
| `webhook` | Available | Picks one of the form's own webhooks by its URL. Off until you switch it on per form. |
| `_utm_source`, `_utm_medium`, `_utm_campaign`, `_utm_term`, `_utm_content` | Available | UTM tags from the visitor's landing page, stored as the submission's source. Our client script fills them in. |
| `_referrer` | Available | The page that linked to your site, stored as the submission's source. Our client script fills it in. |

## A Form Using Several Hidden Fields

```html
<form action="https://api.webfreeform.com/submit" method="POST">
  <input type="hidden" name="access_key" value="YOUR_ACCESS_KEY" />
  <input type="hidden" name="subject" value="New quote request" />
  <input type="hidden" name="from_name" value="Example Ltd website" />
  <input type="hidden" name="redirect" value="https://example.com/thanks" />
  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" autocomplete="off" />

  <label for="q-name">Name</label>
  <input id="q-name" type="text" name="name" autocomplete="name" required />
  <label for="q-email">Email</label>
  <input id="q-email" type="email" name="email" autocomplete="email" required />
  <label for="q-details">What do you need?</label>
  <textarea id="q-details" name="details" required></textarea>
  <button type="submit">Request a quote</button>
</form>
```

The notification arrives with the subject "New quote request", from "Example Ltd website", with Reply-To set to the visitor's address. It lists three rows: name, email and details. The visitor then lands on your thank-you page.

<figure class="wff-figure"><img src="/images/docs/forms/reserved-fields/hidden-form-fields-reserved-vs-content-1600.webp" srcset="/images/docs/forms/reserved-fields/hidden-form-fields-reserved-vs-content-800.webp 800w, /images/docs/forms/reserved-fields/hidden-form-fields-reserved-vs-content-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Hidden form fields are read as settings, while the visitor's own fields are shown in the notification email" width="1600" height="900" loading="lazy" decoding="async"><figcaption>In this form the hidden fields set the subject, the sender and the thank-you page. Name, email and details arrive as the three rows you read.</figcaption></figure>

Hidden inputs are only hidden from view. Anyone can read them in the page source and change them before sending, so never put anything secret in one. Each field below is designed with that in mind: none of them can send email to a stranger or reveal your data.

## `access_key`

```html
<input type="hidden" name="access_key" value="YOUR_ACCESS_KEY" />
```

Identifies the form. The key is a UUID and is public by design: anyone can see it in your page source, and that is fine, because it only lets someone send to your form. It cannot read submissions or change settings. If a key is abused, pause the form, add [allowed domains](/docs/features/spam-protection#allowed-domains), or create a new form.

Instead of a field, you can put the key in the URL: `POST https://api.webfreeform.com/submit/YOUR_ACCESS_KEY`. If both are present, the URL wins. A missing key gets "Missing access_key. Add a hidden access_key field to your form." a malformed one gets "Invalid access key. Copy it again from your dashboard." and an unknown one gets "Invalid access key. No form uses this key, so check it against the key on your form's Setup page."

`apikey` is accepted as an alias for compatibility.

## `subject`

```html
<input type="hidden" name="subject" value="New booking request" />
```

Sets the subject line of the notification email. Line breaks and control characters are removed and the subject is cut at 150 characters, so it can never be used to inject email headers.

Without it we use the form's default subject from the dashboard, or else "New submission: " followed by the form name, followed by "from" and the sender when the form has a name field. For example: "New submission: Contact form from Ada". The dashboard subject can include values from the submission, such as `New {field:topic} request`. See [values from the submission](/docs/features/email-notifications#values-from-the-submission-in-the-subject-and-intro).

Unless the form groups its emails into one thread, a short reference such as `#8X324C` is added to the end, so Gmail keeps each submission in its own conversation.

### A Form Subject Line That Changes With The Visitor's Choice

A good subject line makes your inbox easier to sort and filter. You can build one from a select before the form is sent:

```html
<select name="topic" id="topic">
  <option>Sales</option>
  <option>Support</option>
</select>
<input type="hidden" name="subject" id="subject" value="Website enquiry" />
<script>
  const topic = document.getElementById("topic");
  const subject = document.getElementById("subject");
  topic.addEventListener("change", () => (subject.value = `Website enquiry: ${topic.value}`));
</script>
```

With an email rule such as "subject contains Support", support messages can go straight to their own folder.

## `from_name`

```html
<input type="hidden" name="from_name" value="Acme website" />
```

Sets the sender name of the notification for this submission, up to 80 characters on one line. Only the name changes; the sending address is always ours (`notifications@notify.webfreeform.com` on the hosted service), which keeps SPF, DKIM and DMARC aligned and gives the email a better chance of reaching your inbox.

Without it we use the form's **From name** setting, or else "WebfreeForm". Setting a clear sender name per site helps when several sites send to the same inbox.

## `replyto`

```html
<input type="hidden" name="replyto" value="sales@example.com" />
```

Sets the Reply-To address of the notification. It must look like a single email address; anything else is ignored.

Without it, the Reply-To is the form's **Reply-to address** setting, else the visitor's email field when that holds a valid address. If none of them is valid, the notification has no Reply-To.

### When To Use A Reply-To Field

Most forms don't need it: a visible email input already sets the Reply-To, so pressing Reply answers the visitor. For a fixed address, such as a shared sales inbox, the **Reply-to address** setting is simpler. Use replyto when the address changes per submission, or when your form names its email input differently, for example "Work email". In that case copy the value across before sending, or rename the input to email.

## `redirect`

```html
<input type="hidden" name="redirect" value="https://example.com/thanks" />
```

After a normal (non-JavaScript) form post, the visitor is sent to this URL. It must be an absolute http or https URL on the same host as the page that sent the form. Other values are ignored and the form's saved redirect is used instead. Details and examples are in [redirect after form submit](/docs/forms/redirects).

The field has no effect on JavaScript requests that ask for JSON; your code decides what to show.

## `botcheck`

```html
<input type="checkbox" name="botcheck" style="display:none" tabindex="-1" autocomplete="off" />
```

A honeypot: a field people never see but simple bots fill in. When botcheck arrives filled in, we answer as if everything worked, but we don't store or email anything. Leave it empty and hidden. An empty value, `false`, `0` or `off` counts as empty, so an unchecked checkbox sent as JSON `false` is fine. The honeypot is on by default and can be switched off per form. See [spam protection](/docs/features/spam-protection#honeypot).

The tabindex and autocomplete attributes matter. They stop keyboard users from tabbing into it and stop browsers from auto-filling it, either of which would make a real message look like a bot.

## Captcha Tokens

| Field | Provider |
|---|---|
| `cf-turnstile-response` | Cloudflare Turnstile |
| `h-captcha-response` | hCaptcha |
| `g-recaptcha-response` or `recaptcha_response` | Google reCAPTCHA v3 |

Each provider's widget adds its token field to your form for you. When a form has a captcha turned on in its settings, we check the token with the provider on every submission. A missing or invalid token gets `400 Captcha verification failed. Please complete the captcha and try again.` Without a captcha turned on, these fields are removed and ignored.

If the provider can't be reached, the submission is accepted and marked unverified, so an outage on their side doesn't take your form down. The content filter still runs.

Setup steps are in [Cloudflare Turnstile](/docs/features/turnstile) and [spam protection](/docs/features/spam-protection#captchas).

## `ccemail`

```html
<input type="hidden" name="ccemail" value="sales@example.com; billing@example.com" />
```

Sends a copy of this submission's notification to more of your own addresses. Switch it on in the form's **Settings**, under **Email notifications**, with **Allow the `ccemail` field**. Until then the field is removed and ignored.

Only addresses that are verified linked emails on your account, and that can still receive mail, get a copy. Up to 5 addresses are read, separated by commas, semicolons or spaces. Anything else is dropped without an error, so nobody can use your form to email strangers. The extra addresses appear on the email's "Copied to" line.

For a fixed list, set recipients as To, Cc or Bcc in **Email notifications** instead. See [Cc and Bcc](/docs/features/email-notifications#cc-and-bcc).

## `webhook`

```html
<input type="hidden" name="webhook" value="https://hooks.example.com/forms/quotes" />
```

Picks which of the form's webhooks receives this submission. Switch it on in the form's **Settings**, under **Files and fields**, with **Allow the `webhook` field**.

The value must exactly match the URL of a webhook already added in the form's **Integrations** tab. Any other URL is ignored: we never send a request to an address taken from a submission. See [Webhooks and integrations](/docs/features/webhooks).

## Source Fields For UTM Tags And The Referrer

```html
<input type="hidden" name="_utm_source" value="newsletter" />
<input type="hidden" name="_utm_campaign" value="spring-offer" />
<input type="hidden" name="_referrer" value="https://news.example.org/issue-12" />
```

These six fields record where a visitor came from:

| Field | Value |
|---|---|
| `_utm_source` | Where the visit came from, such as `google` or `newsletter` |
| `_utm_medium` | The kind of traffic, such as `cpc` or `email` |
| `_utm_campaign` | The campaign name |
| `_utm_term` | The paid search keyword |
| `_utm_content` | Which ad or link was clicked |
| `_referrer` | The page that linked to your site |

We store them with the submission as its source. They never appear as form fields in the dashboard, notification emails, exports or integrations. You see them in the open submission, in the form's [Insights](/docs/features/insights) card, in the `source` object of the JSON export and the [Submissions API](/docs/reference/submissions-api#list-submissions) and, if you turn on **Show where it was sent from** in the form's notification settings, in small print under the fields of the notification email.

Each UTM value is cut to 100 characters, with control characters removed. `_referrer` must be an `http` or `https` address, and we keep only its origin and path: the query string and anything after `#` are dropped, because they can hold personal data. Anything else is ignored.

You don't have to add these fields yourself. When the page loads our client script, `wff.js`, it reads the UTM tags and the referring site from the first page of the visit, keeps them in the browser's session storage, and adds the hidden fields when the form is sent. It sends the referrer only when it is another site, and it leaves alone any field your form already has. To turn this off, add `data-source="off"` to the script tag:

```html
<script src="https://webfreeform.com/client/wff.js" data-source="off" async defer></script>
```

A plain HTML form without the script can send the same fields itself. [Insights and source tracking](/docs/features/insights) has examples for both.

## Fields That Are Not Reserved But Matter

| Field | Effect |
|---|---|
| `email` or `Email` | Shown as content and used as the Reply-To address when it is a valid email and neither `replyto` nor the form's reply-to address is set. When the form's [autoresponder](/docs/features/autoresponder) is on, the confirmation goes to this address. Never used as a notification recipient. |
| `name` | Shown as content and used in the default subject line. |

Ordinary hidden inputs work too. A hidden field such as `<input type="hidden" name="Page" value="Pricing">` arrives as a normal row in the email and the dashboard. For campaigns, the [source fields](#source-fields-for-utm-tags-and-the-referrer) above are usually the better fit, because they feed the Insights card.

## Underscore Names From Other Services

Apart from the source fields above, names that start with an underscore are not reserved here. Fields such as `_subject`, `_replyto`, `_next` or `_gotcha` arrive as ordinary content. Rename them to subject, replyto, redirect and botcheck. The [Formspree migration guide](/docs/reference/migrating-from-formspree) has the full mapping.

## Hidden Form Fields FAQ

### Can Visitors See Or Change Hidden Fields?

They can't see them on the page, but anyone can read them in the source and edit them in developer tools. That's why the redirect field only accepts your own site, the subject and sender name are cleaned to one line, ccemail only reaches your own verified addresses, and webhook only picks a URL you already added.

### Why Is My Subject Not Used?

Check the spelling and case: it must be exactly subject. Check also that the input has a value and is inside the form element.

### Do Hidden Fields Count Towards The 100-Field Limit?

Yes. The limit counts every distinct name in the request, reserved or not.

## Related

- [Form submission API reference](/docs/reference/submit-api) for request formats, limits and every error.
- [HTML contact form](/docs/forms/html-forms) for checkboxes, multi-selects and nameless fields.
- [FAQ and troubleshooting](/docs/help/faq).
