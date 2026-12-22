---
title: Form Spam Protection
description: "Form spam protection in WebfreeForm: the honeypot field, a content filter, an AI spam check on by default, your own spam rules, captchas (Turnstile, hCaptcha, reCAPTCHA v3), allowed domains and rate limits."
section: Features
order: 1
navTitle: Spam Protection
seoTitle: "Form Spam Protection And Honeypot Field | WebfreeForm"
updated: 2026-12-14
---

WebfreeForm's form spam protection is a set of checks that every submission passes through before it reaches your inbox. A public contact form attracts bots sooner or later, and no single check stops all of them, so this page explains what each layer does, how it is built, and which ones to turn on for your site. Every check is available on every plan, including Free.

| Check | Default | What it does |
|---|---|---|
| Rate limits | Always on | Slows floods from one IP address or against one access key. |
| Allowed domains | Off | Accepts submissions only from websites you list. |
| Honeypot | On | Silently drops submissions that fill a hidden field. |
| Captcha | Off | Requires a valid Turnstile, hCaptcha or reCAPTCHA v3 token. |
| Content filter | On, basic level | Moves messages that look like spam to the Spam folder instead of emailing them. A strict level adds more rules. |
| Spam rules | Empty | Your own blocked words, emails, domains and countries, plus a duplicate filter. |
| AI spam check | On | An AI model reads submissions that passed everything else and moves likely spam to the Spam folder. |

You change everything except rate limits in the form's **Spam protection**, **Spam rules** and **Allowed domains** settings. Changes reach the submit endpoint straight away.

## The Order Of The Checks

The checks run in a fixed order, cheapest first, so a bot flood is turned away before it costs anything:

1. The per-IP rate limit and any one-hour IP block, before the request body is even read.
2. The access key format and the per-key rate limit.
3. Whether the form exists and is not paused.
4. Allowed domains.
5. The honeypot field.
6. Your monthly submission limit.
7. The captcha, if the form has one.
8. The content filter, including the blocked email domain list.
9. Your [spam rules](/docs/features/spam-rules): block lists, the duplicate filter and the daily limit per visitor.
10. The AI spam check.

The first eight run when the request arrives. A submission that passes them is queued, and the last two run when it is stored, before anything is emailed. One that fails a check is either rejected with an error, dropped quietly (the honeypot) or stored as spam (the content filter, spam rules and the AI check).

<figure class="wff-figure"><img src="/images/docs/features/spam-protection/spam-protection-check-pipeline-1600.webp" srcset="/images/docs/features/spam-protection/spam-protection-check-pipeline-800.webp 800w, /images/docs/features/spam-protection/spam-protection-check-pipeline-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Form spam protection pipeline: rate limits, allowed domains, honeypot, captcha and spam filter before the inbox" width="1600" height="900" loading="lazy" decoding="async"><figcaption>The main checks in the order they run. When the content filter flags a message, it goes to the Spam folder instead of your inbox.</figcaption></figure>

<span id="honeypot"></span>

## How The Honeypot Field Works

A honeypot field is a form input that people never see but many bots fill in, because they complete every field they find. Add a hidden field named `botcheck` to your form:

```html
<input type="checkbox" name="botcheck" style="display:none" tabindex="-1" autocomplete="off" />
```

When `botcheck` arrives with any value:

- the visitor (or bot) gets a normal success response or redirect,
- nothing is stored and nothing is emailed,
- it doesn't count towards your monthly limit.

We answer as if it worked so the bot has no signal to adapt to. Keep the field empty and hidden, and leave `tabindex="-1"` so keyboard users never land on it. `autocomplete="off"` stops browsers from filling it for real visitors. A hidden text input works too.

The **Honeypot** switch in the form's settings turns this check off if a tool you use fills hidden fields, such as some browser extensions or form-filling test scripts.

A honeypot costs visitors nothing and catches the simplest bots. It does little against a bot written for your page, or one that runs a real browser and only fills visible fields. That is what the other layers are for.

## Content Filter For Contact Form Spam

Every submission that gets past the honeypot and captcha goes through the content filter. It has two levels, which you pick in the form's **Spam protection** settings. Basic is the default.

| Level | A submission is marked as spam when |
|---|---|
| Basic | It has more than three links, contains a phrase from a short built-in list of spam keywords (such as "casino" or "seo services"), or its `email` field uses a blocked email domain. |
| Strict | Any of the basic rules matches, or it has more than one link, a link in a name field, Latin and Cyrillic letters mixed inside one word, Cyrillic next to Chinese, Japanese or Korean text, a field of 20 or more letters that is almost all capitals, one letter or `!`, `?` or `$` repeated eight times in a row, or it was sent less than three seconds after the page loaded. |

The strict rules catch common tricks: a URL typed into the name field, a Cyrillic "е" in "frее" to slip past keyword lists, or a bot that submits the instant the page opens. They can also catch a real person now and then, so try Strict on a form that already gets spam and check the Spam tab for a few days afterwards. A message written entirely in Russian, Chinese or any other single script is fine on both levels.

When the filter flags a submission:

- it is stored in the **Spam** tab of your dashboard with the reason, such as "4 links", "Blocked domain mailinator.com" or "Sent too fast",
- it is never emailed or sent to your integrations,
- it doesn't count towards your monthly submissions,
- the sender still sees a success response.

A false positive is never lost, so check the Spam tab now and then and use **Not spam** to move a message to the inbox. On the Free plan, spam is deleted automatically after 7 days.

### Blocked Email Domains

We keep a list of throwaway email services, such as Mailinator and YOPmail. A submission whose `email` field uses one of them, or a subdomain of one, goes to the Spam tab at both levels. The list is the same for every form and you can't edit it. If you need submissions from such an address, move them out of Spam with **Not spam**, or turn the filter off as described below.

### The Timing Field

The "sent too fast" rule needs to know when the page loaded. It reads a hidden field named `_t` that holds the number of milliseconds between the page loading and the form being sent. Without `_t` the rule is skipped, so forms that don't send it work as before. Our client script, `/client/wff.js`, adds the field for you. Without the script, add it to a plain HTML form like this:

```html
<input type="hidden" name="_t" value="" />
<script>
  const loaded = Date.now();
  document.querySelector("form").addEventListener("submit", (event) => {
    event.target.elements._t.value = String(Date.now() - loaded);
  });
</script>
```

`_t` is never stored, emailed or shown in your dashboard, whether or not the filter is on. Only the strict level uses it.

### Turning The Filter Off

The **Block spam** switch turns the filter off, but only when the form also has a captcha or allowed domains. A form with no other protection always keeps the filter on. One reason to turn it off: a form where links are expected, such as a link-submission or job-application form where people paste several URLs. Strict is a poor fit for those forms too.

The built-in keyword list is fixed. To block your own words, email addresses, domains or countries, use [spam rules](/docs/features/spam-rules).

## AI Spam Check

Some spam is written by people or by a language model, so it has no links, no keywords and no odd characters for the content filter to catch. The AI spam check reads each submission that passed every other check and moves it to the Spam folder when the model is at least 85% sure it is spam, such as an SEO offer, a link-building pitch or a scam. The Spam tab shows the label **AI check** and a short reason.

It is on for every new and existing form, on every plan, Free included. The model is Jev by TypeSafe, which we reach through OpenRouter with zero data retention. It reads only the subject and the field values, never the visitor's IP address or browser details. If the model is slow or returns an error, the submission is treated as clean, so the check never loses a message. Each account has a daily number of AI checks (1,000 a day on Free); past that, submissions are stored without the check until the next day (UTC).

To turn it off for a form, switch off **AI spam check** in the form's **Spam rules** settings. [Spam rules and the AI check](/docs/features/spam-rules#ai-spam-check) has the details.

## Captchas

Turnstile, hCaptcha and Google reCAPTCHA v3 work on every plan. You use your own keys from the provider: the site key goes in your page, and the secret key goes in the form's settings. We store the secret encrypted (AES-GCM) and never show it again.

| Provider | Token field | Notes |
|---|---|---|
| Cloudflare Turnstile | `cf-turnstile-response` | Usually invisible to visitors. Step-by-step guide: [Cloudflare Turnstile form setup](/docs/features/turnstile). |
| hCaptcha | `h-captcha-response` | Create a site in your hCaptcha account and use its site key and secret. |
| Google reCAPTCHA v3 | `g-recaptcha-response` or `recaptcha_response` | Score-based and invisible. You pick the minimum score (default 0.5). |

To turn one on:

1. Add the provider's widget or script to your form, using your site key.
2. In the form's **Spam protection** settings, pick the provider under **Captcha** and paste your secret key.
3. Save, then send a test submission.

When a captcha is on, a missing or invalid token gets `400 Captcha verification failed. Please complete the captcha and try again.` For reCAPTCHA v3, a score below your minimum counts as invalid. If the provider itself is down or doesn't answer within three seconds, we accept the submission and mark it as unverified, so an outage at the provider doesn't take your form offline. The content filter still runs.

### hCaptcha Example

```html
<form action="https://api.webfreeform.com/submit" method="POST">
  <input type="hidden" name="access_key" value="YOUR_ACCESS_KEY" />
  <input type="email" name="email" required />
  <textarea name="message" required></textarea>
  <div class="h-captcha" data-sitekey="YOUR_HCAPTCHA_SITE_KEY"></div>
  <button type="submit">Send</button>
</form>
<script src="https://js.hcaptcha.com/1/api.js" async defer></script>
```

The widget adds `h-captcha-response` (and a `g-recaptcha-response` copy) to the form when the visitor completes it. Both names are reserved, so neither shows up in your email.

### reCAPTCHA v3 Example

reCAPTCHA v3 has no checkbox. You ask for a token when the visitor submits, then send the form:

```html
<form id="contact" action="https://api.webfreeform.com/submit" method="POST">
  <input type="hidden" name="access_key" value="YOUR_ACCESS_KEY" />
  <input type="hidden" name="g-recaptcha-response" />
  <input type="email" name="email" required />
  <textarea name="message" required></textarea>
  <button type="submit">Send</button>
</form>
<script src="https://www.google.com/recaptcha/api.js?render=YOUR_RECAPTCHA_SITE_KEY"></script>
<script>
  const form = document.getElementById("contact");
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    grecaptcha.ready(() => {
      grecaptcha.execute("YOUR_RECAPTCHA_SITE_KEY", { action: "submit" }).then((token) => {
        form.elements["g-recaptcha-response"].value = token;
        form.submit();
      });
    });
  });
</script>
```

Tokens expire after about two minutes, which is why the example asks for one on submit rather than on page load.

## Allowed Domains

List the websites that may use a form, and submissions from anywhere else get `403`. Add up to 20 domains in the form's **Allowed domains** settings.

| You add | Accepts |
|---|---|
| `example.com` | `example.com` and `www.example.com` |
| `*.example.com` | `example.com` and every subdomain, such as `shop.example.com` |

How the check works:

- We read the page's host from the browser's `Origin` header, or from `Referer` if there is no `Origin`.
- `localhost`, `127.0.0.1` and `*.localhost` are always accepted, so local testing keeps working. So is the dashboard's own **Send test submission** button.
- A request with no `Origin` or `Referer` (for example from a server or `curl`) is rejected with `403 This form only accepts submissions from its allowed websites.` Turn on **Allow server-side posts** if you do send from a server.
- Any other site gets `403 This website is not allowed to use this form. Add it to the form's allowed domains.`

An empty list accepts every website, which is the default. Allowed domains stop someone copying your access key onto another site. They don't stop a script that fakes the `Origin` header, so pair them with a captcha if that matters.

## Rate Limits

Rate limits are always on and you can't change them on the hosted service:

| Limit | Value | When it trips |
|---|---|---|
| Per IP address | 20 submissions a minute | Requests over the limit are rejected. If it happens again within 10 minutes, that IP is blocked for one hour. |
| Per access key | 120 submissions a minute | Requests over the limit are rejected; there is no block. |
| Per IP address, per form | 50 clean submissions in 24 hours | Later ones from that address go to the Spam folder. They are kept for you to see, never emailed, and don't count towards your monthly limit. |

The first two answer `429 Too many requests. Please wait a while and try again.` with a `Retry-After` header: 60 seconds, or 3600 for a blocked IP. The counts are kept per Cloudflare location, so they are approximate. IP addresses are counted by a keyed hash, never stored raw. An IPv6 address is counted by its /64 network, so one device can't dodge the limit by rotating addresses.

The daily cap stops anyone who copies your public access key from using up your monthly limit with one script. Spam has its own ceiling as well: once an account has stored 1,000 spam submissions in a month, further spam that month is dropped without being stored.

The monthly plan limit is separate: see [rate limits and the monthly limit](/docs/reference/submit-api#rate-limits-and-the-monthly-limit).

## Which Spam Protection To Use

Start with the defaults: the honeypot, the content filter and the AI spam check are on for every new form. Then add layers as the spam you see changes.

| Situation | Add |
|---|---|
| A new form on a small site | Nothing. Keep the defaults on. |
| Spam from the same words, senders or countries | [Spam rules](/docs/features/spam-rules) |
| Your access key shows up on other sites | Allowed domains |
| Spam keeps arriving with real-looking text | A captcha, usually Turnstile |
| A form posted from your own server | Allowed domains with **Allow server-side posts** |
| A sudden flood | Pause the form, then add a captcha |

### Honeypot As A Captcha Alternative

If you'd rather not load a third-party script, the honeypot plus the content filter and the AI check is a captcha alternative that adds nothing visible to the page. It stops a good share of automated contact form spam. When a determined bot gets past it, add a captcha.

### Turnstile Or hCaptcha As A reCAPTCHA Alternative

All three captchas work the same way here. Many site owners look for a reCAPTCHA alternative for privacy reasons or because they don't want a Google script on the page. Cloudflare Turnstile and hCaptcha are both drop-in options: you swap the widget and the secret, and nothing else about your form changes.

## Tips

- Keep the honeypot field in every form.
- Add your domains to the allowed list once the site is live.
- Use `type="email"` and `required` so browsers reject obvious garbage before it is sent.
- If a form is being flooded, pause it from the dashboard. Paused forms reject submissions with `403` until you resume them.

## Related

- [Spam rules and the AI spam check](/docs/features/spam-rules)
- [Cloudflare Turnstile on an HTML form](/docs/features/turnstile)
- [Field reference](/docs/forms/reserved-fields) for the token field names.
- [Form submissions dashboard](/docs/features/dashboard), where the Spam tab lives.
- [Contact form emails going to spam](/docs/help/emails-in-spam), for notifications landing in your junk folder.
- [Pricing](/pricing): every check on this page is included in Free.
