---
title: Send An HTML Form To Email
description: Send an HTML form to email with no server code. Compare mailto, PHP mail and a form backend, then copy a plain form or a fetch version.
section: Framework guides
order: 1
navTitle: Plain HTML And JS
seoTitle: "HTML Form To Email Without A Backend | WebfreeForm"
updated: 2026-12-13
---

To send an HTML form to email, the form has to post its data to something that can send mail, because a browser can't send email by itself. It can only submit the fields to a URL. This guide compares the usual ways to get form data into an inbox, then sets up the simplest one for a static site: a plain HTML form that posts to WebfreeForm, which stores each submission and emails it to you. It works with no build step and no JavaScript, and an optional `fetch` version is at the end.

## Ways To Send A Form To Email

People usually weigh four options. They differ in what they need from your hosting and in how reliably the email arrives.

| Option | What it needs | Main drawback |
|---|---|---|
| `mailto:` form action | Nothing | Opens the visitor's mail app instead of sending |
| PHP `mail()` or another server script | A host that runs your code and can send mail | You maintain the code, spam checks and deliverability |
| JavaScript alone in the browser | Not possible | Browsers can't connect to a mail server |
| A form backend | A URL to post to | Data passes through a third party |

### The `mailto:` Action

`<form action="mailto:you@example.com">` is the oldest answer, and it doesn't really send anything. The browser hands the fields to the visitor's default mail app as a half-written message. Many visitors have no mail app set up, especially on shared or work computers, and nothing is sent until they press Send in that app. Your address also sits in the page, where scrapers collect it.

<figure class="wff-figure"><img src="/images/docs/frameworks/plain-js/mailto-vs-form-backend-comparison-1600.webp" srcset="/images/docs/frameworks/plain-js/mailto-vs-form-backend-comparison-800.webp 800w, /images/docs/frameworks/plain-js/mailto-vs-form-backend-comparison-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="HTML form to email compared: mailto opens the visitor's mail app, while a form backend sends the message directly" width="1600" height="900" loading="lazy" decoding="async"><figcaption>With mailto the visitor still has to send the email; a form backend receives the post and sends it for you.</figcaption></figure>

### PHP `mail()` And Server Scripts

If your host runs PHP, a short script can read `$_POST` and call `mail()`. It works, but it is now your code to look after. Mail sent from a shared web server often lacks the SPF and DKIM alignment that inbox providers check, so it tends to land in junk. You also need to strip line breaks from anything you put into email headers, add your own spam checks, and the script won't run at all on static hosts such as GitHub Pages, Netlify or Cloudflare Pages.

### Why JavaScript Can't Send Email Alone

Sending email means talking to a mail server, and browsers don't allow web pages to open those connections. Any "JavaScript send email" approach is JavaScript calling an HTTP API that sends the mail on its side. That API is a form backend, whatever it calls itself.

### A Form Backend

A form backend is a hosted URL that accepts form posts, stores them and emails you. You keep your own HTML and styling, and you don't run a server. The trade-off is that submissions pass through the service, so check where it keeps data and for how long; WebfreeForm's answers are on [form data handling](/docs/help/security-privacy). The rest of this guide uses WebfreeForm, and it works the same on any host.

## How The HTML Form Gets Sent To Email

The form's `action` is `https://api.webfreeform.com/submit`. When a visitor presses Send, the browser posts the fields there. WebfreeForm checks the access key and the spam rules, stores the submission in your dashboard and queues an email to each address you have verified. The browser then gets a `303` redirect to your thank-you page.

<figure class="wff-figure"><img src="/images/docs/frameworks/plain-js/html-form-to-email-flow-1600.webp" srcset="/images/docs/frameworks/plain-js/html-form-to-email-flow-800.webp 800w, /images/docs/frameworks/plain-js/html-form-to-email-flow-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="HTML form to email flow: the form POSTs its fields to a form backend, which sends them to your email inbox" width="1600" height="900" loading="lazy" decoding="async"><figcaption>The only thing on your page is the form; the backend does the storing and sending.</figcaption></figure>

## 1. Get An Access Key

[Get a free access key](https://app.webfreeform.com/login?signup=1), then create a form in the dashboard and copy its key. The Free plan includes 500 submissions a month.

The key is public by design. It lets people send to your form, nothing more: it can't read submissions or change settings. Because anyone can copy it from your page source, add your domain under the form's **Allowed domains** settings. `example.com` accepts `example.com` and `www.example.com`, and posts from any other website get a `403`. `localhost` and `127.0.0.1` are always accepted, so local testing keeps working.

## 2. Add The HTML Form

```html
<form action="https://api.webfreeform.com/submit" method="POST">
  <input type="hidden" name="access_key" value="YOUR_ACCESS_KEY" />
  <input type="hidden" name="subject" value="New message from example.com" />
  <input type="hidden" name="redirect" value="https://example.com/thanks" />

  <label for="name">Name</label>
  <input id="name" name="name" autocomplete="name" required />

  <label for="email">Email</label>
  <input id="email" type="email" name="email" autocomplete="email" required />

  <label for="message">Message</label>
  <textarea id="message" name="message" required></textarea>

  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" autocomplete="off" />
  <button type="submit">Send</button>
</form>
```

What each part does:

- `action` and `method="POST"` send the data to WebfreeForm.
- `access_key` says which form, and so which inbox, it belongs to.
- `subject` sets the email's subject line.
- `redirect` is where the visitor lands afterwards. It must be a full URL on the same site as the form; see [redirects](/docs/forms/redirects).
- `email` becomes the Reply-To of the notification, so pressing Reply answers the visitor.
- `botcheck` is a hidden honeypot. Bots tick it, people don't, and ticked submissions are dropped.
- Every other field with a `name` arrives in the email as a label and value.

The [field reference](/docs/forms/reserved-fields) lists the other special names, such as `from_name` and `replyto`.

## 3. Add A Thank-You Page

Create `thanks.html` on your site with a short confirmation and a link back to the home page. Add `<meta name="robots" content="noindex">` so it stays out of search results. If you skip the `redirect` field, WebfreeForm uses the redirect saved in the form's settings, or else shows its own thank-you page.

## 4. Send A Test

Open the page, fill in the form and press Send. You land on the thank-you page, the submission appears in your dashboard, and the email arrives shortly after. Reply to it and your answer goes to the visitor's `email` address.

Test through a web server, not by double-clicking the file. A page opened as `file://` sends no usable origin, so a form with allowed domains rejects it. `npx serve` or `python3 -m http.server` gives you a `localhost` address in a few seconds.

## Submit The Form With JavaScript

To stay on the page and show an inline message, add `data-wff` to the form, a status line inside it, and this script. Because the form keeps its `action`, it still works if the script fails to load.

```html
<form action="https://api.webfreeform.com/submit" method="POST" data-wff>
  <!-- the same fields as above -->
  <p data-status role="status" aria-live="polite"></p>
</form>

<script>
  document.querySelectorAll("form[data-wff]").forEach((form) => {
    const status = form.querySelector("[data-status]");
    const button = form.querySelector("button[type=submit]");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      status.textContent = "Sending...";
      button.disabled = true;
      try {
        const res = await fetch(form.action, {
          method: "POST",
          headers: { Accept: "application/json" },
          body: new FormData(form),
        });
        const result = await res.json();
        status.textContent = result.success ? "Thank you! Message sent." : result.message;
        if (result.success) form.reset();
      } catch {
        status.textContent = "Network error. Please try again.";
      } finally {
        button.disabled = false;
      }
    });
  });
</script>
```

The `Accept: application/json` header matters. Without it WebfreeForm answers with a redirect, and `fetch` follows it and hands you an HTML page instead of JSON. The `redirect` field is ignored for JSON requests, so you can leave it in for visitors without JavaScript.

A successful reply looks like this:

```json
{
  "success": true,
  "message": "Form submitted successfully",
  "data": { "name": "Ada", "email": "ada@example.com", "message": "Hello" },
  "body": {
    "message": "Form submitted successfully",
    "data": { "name": "Ada", "email": "ada@example.com", "message": "Hello" }
  }
}
```

`data` holds the stored fields without the reserved ones. Errors come back as `{ "success": false, "message": "..." }`, and the messages are written for visitors, so you can show them as they are.

If you build the data yourself, send JSON instead of `FormData`:

```js
const res = await fetch("https://api.webfreeform.com/submit", {
  method: "POST",
  headers: { "Content-Type": "application/json", Accept: "application/json" },
  body: JSON.stringify({
    access_key: "YOUR_ACCESS_KEY",
    email: "ada@example.com",
    message: "Hello",
  }),
});
```

[JavaScript and AJAX](/docs/forms/javascript) covers both formats and every error.

## Stop Spam

The honeypot stops simple bots. A content filter also runs on every submission and moves likely spam to the **Spam** tab instead of emailing it. For more, every plan includes:

- a captcha: [Cloudflare Turnstile](/docs/features/turnstile), hCaptcha or reCAPTCHA v3, with your own keys,
- allowed domains, so the key only works on your site,
- rate limits, which are always on.

For Turnstile on a plain page, add `<div class="cf-turnstile" data-sitekey="YOUR_TURNSTILE_SITE_KEY"></div>` inside the form, load `https://challenges.cloudflare.com/turnstile/v0/api.js`, and paste the secret key in the form's **Spam protection** settings. If you submit with `fetch`, call `turnstile.reset()` after each attempt, because a token works only once. See [spam protection](/docs/features/spam-protection).

## Where To Host The Page

The form needs nothing from your host, so any static host works: upload the HTML to GitHub Pages, Netlify, Cloudflare Pages, Vercel, an S3 bucket or ordinary shared hosting. Using a site builder or framework? The [Astro](/docs/frameworks/astro), [Hugo](/docs/frameworks/hugo), [Jekyll](/docs/frameworks/jekyll) and [Eleventy](/docs/frameworks/eleventy) guides show the same form in each tool's templates.

## Common Problems

- The console shows a CORS error. The endpoint allows every origin. Check the URL is exactly `https://api.webfreeform.com/submit`, disable ad blockers, and if your page sends a Content-Security-Policy, allow the API in `connect-src` and `form-action`.
- It works on `localhost` but not on the live site. Add the live domain to **Allowed domains**.
- `Missing access_key`: the hidden `access_key` input is missing, empty or outside the `<form>`.
- A field is missing from the email. Give the input a `name`, and keep it inside the `<form>`.
- The browser shows JSON after submitting. That is an error message for the visitor; read it. A common one is `Invalid access key`.
- The redirect is ignored. Use a full `https://` URL on the same host as the form.
- `429 Too many requests`: more than 20 posts a minute from one visitor (blocked for an hour if they keep going), more than 120 a minute to the form, or the account used its monthly submissions. See [pricing](/pricing).
- The email went to junk. See [contact form emails going to spam](/docs/help/emails-in-spam).

## FAQ

### Can I Send An HTML Form To Email Without PHP?

Yes. Point the form's `action` at a form backend. The backend receives the post and sends the email, so your site can be plain HTML on any static host.

### Can JavaScript Send Email Directly From The Browser?

No. Browsers can't connect to mail servers. JavaScript can only call an HTTP API, such as the `fetch` example above, which sends the email for you.

### Does The Visitor Need An Email App?

No. That is only true of `mailto:`. With a form backend, the visitor presses Send and stays in the browser.

### Is My Email Address Visible In The Page?

No. The page only contains the access key. Recipients are set in the dashboard and must confirm their address before they get anything.

## Related

- [Quick start](/docs/getting-started/quickstart), to get an access key and send a test submission.
- [Static site contact form](/docs/getting-started/static-site-contact-form), comparing the ways to add a form to a static site.
- [HTML contact form](/docs/forms/html-forms) for field types and validation.
- [FAQ and troubleshooting](/docs/help/faq).
