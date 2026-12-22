---
title: Astro Contact Form
description: Build an Astro contact form with no API route or adapter. A copy-paste component, a thank-you page, optional fetch, Turnstile and deploy notes.
section: Framework guides
order: 4
navTitle: Astro
seoTitle: "Astro Contact Form Without A Backend | WebfreeForm"
updated: 2026-12-13
---

An Astro contact form can be a plain HTML `<form>` that posts to WebfreeForm, so it works on a fully static Astro site with no API route, no adapter and no client JavaScript. Each submission is stored in your dashboard and emailed to the addresses you have verified. This guide gives you a copy-paste component, a thank-you page, an optional script that submits without leaving the page, spam protection and notes for each common host.

You need an access key. [Get a free one](https://app.webfreeform.com/login?signup=1), create a form in the dashboard and copy its key. The Free plan includes 500 submissions a month.

## How Astro Forms Reach Your Inbox

Astro renders pages to HTML at build time by default. A static page has no server behind it, so a form needs somewhere else to send its data. The component below sets the form's `action` to `https://api.webfreeform.com/submit`. When a visitor presses Send, the browser posts the fields straight to that endpoint.

WebfreeForm checks the access key, runs the spam checks, stores the submission and queues the email. For a normal form post it answers with a `303` redirect, so the browser lands on your thank-you page. For a `fetch` request that asks for JSON it answers with JSON instead, and your script shows a message on the same page.

<figure class="wff-figure"><img src="/images/docs/frameworks/astro/astro-contact-form-component-to-inbox-1600.webp" srcset="/images/docs/frameworks/astro/astro-contact-form-component-to-inbox-800.webp 800w, /images/docs/frameworks/astro/astro-contact-form-component-to-inbox-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Astro contact form flow: ContactForm.astro posts to /submit, then WebfreeForm sends it to your inbox and dashboard" width="1600" height="900" loading="lazy" decoding="async"><figcaption>The component posts directly to the submit endpoint, so the Astro site itself stays static.</figcaption></figure>

Because the form is ordinary HTML, it keeps working if JavaScript fails to load or is turned off. The script later on this page is an extra layer on top.

## Build The Contact Form Component

Create `src/components/ContactForm.astro`:

```astro
---
// src/components/ContactForm.astro
const accessKey = import.meta.env.PUBLIC_WFF_ACCESS_KEY ?? "YOUR_ACCESS_KEY";
const thanksUrl = new URL("/thanks/", Astro.url).href;
---
<form action="https://api.webfreeform.com/submit" method="POST" data-wff>
  <input type="hidden" name="access_key" value={accessKey} />
  <input type="hidden" name="redirect" value={thanksUrl} />
  <input type="hidden" name="subject" value="New message from the website" />

  <label for="cf-name">Name</label>
  <input id="cf-name" name="name" autocomplete="name" required />

  <label for="cf-email">Email</label>
  <input id="cf-email" type="email" name="email" autocomplete="email" required />

  <label for="cf-message">Message</label>
  <textarea id="cf-message" name="message" rows="5" required></textarea>

  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" autocomplete="off" />
  <button type="submit">Send</button>
  <p data-status role="status" aria-live="polite"></p>
</form>
```

Then use it in any page, for example `src/pages/contact.astro`:

```astro
---
import ContactForm from "../components/ContactForm.astro";
---
<h1>Contact us</h1>
<ContactForm />
```

What the fields do:

- `access_key` tells WebfreeForm which form, and so which inbox, the submission belongs to.
- `redirect` is the page the visitor lands on after a normal post.
- `subject` sets the subject line of the notification email.
- `email` becomes the Reply-To of the notification, so you can answer the visitor from your inbox.
- `botcheck` is a hidden honeypot. People never tick it; bots that fill every field do.
- Every other input with a `name` arrives in the email as a label and a value.

The full list of special names is in the [field reference](/docs/forms/reserved-fields).

## Where To Keep The Access Key

Put the key in `.env` at the project root:

```bash
PUBLIC_WFF_ACCESS_KEY=YOUR_ACCESS_KEY
```

The `PUBLIC_` prefix tells Astro the value may appear in the browser. That is fine here, because the key ends up in the page's HTML anyway. It only lets someone send to your form. It cannot read submissions, change settings or reach your account. Keeping it in `.env` lets you use a different form for staging and production without editing the component.

If you prefer type-checked variables, Astro's `astro:env` module works too. Declare the variable in `astro.config.mjs` with `envField.string({ context: "client", access: "public" })` and import it from `astro:env/client` in the component.

Since anyone can copy a public key, lock the form to your own site. In the form's **Allowed domains** settings, add your domain, for example `example.com`. That entry accepts `example.com` and `www.example.com`; `*.example.com` also accepts every subdomain. Submissions from any other website get a `403`. `localhost` and `127.0.0.1` are always accepted, so `astro dev` keeps working.

## Add A Thank-You Page

Create `src/pages/thanks.astro`:

```astro
---
// src/pages/thanks.astro
---
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="robots" content="noindex" />
    <title>Thanks for your message</title>
  </head>
  <body>
    <h1>Thanks, your message is on its way</h1>
    <p>We usually reply within two working days.</p>
    <a href="/">Back to the home page</a>
  </body>
</html>
```

In a real project, wrap it in your layout instead of writing a full `<html>` document.

WebfreeForm follows the `redirect` field only when it is an absolute `http` or `https` URL on the same host as the page that sent the form. The component builds it with `new URL("/thanks/", Astro.url)`. During `astro dev`, `Astro.url` is your dev server address, such as `http://localhost:4321`. During `astro build`, Astro uses the `site` value from `astro.config.mjs`, so set it to your live domain:

```js
// astro.config.mjs
import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://example.com",
});
```

If you leave `site` out, the built pages point the redirect at `localhost`, the host check fails and WebfreeForm falls back to the redirect saved in the form's settings, then to its own thank-you page. The visitor's message is still accepted in every case. See [redirects and thank-you pages](/docs/forms/redirects) for the full rule.

## Submit The Astro Form Without A Page Reload

To keep visitors on the page, add this script to the bottom of `ContactForm.astro`. Astro bundles it and includes it once, however many forms are on the page.

```astro
<script>
  document.querySelectorAll<HTMLFormElement>("form[data-wff]").forEach((form) => {
    const status = form.querySelector<HTMLElement>("[data-status]");
    const button = form.querySelector<HTMLButtonElement>("button[type=submit]");

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (status) status.textContent = "Sending...";
      if (button) button.disabled = true;
      try {
        const res = await fetch(form.action, {
          method: "POST",
          headers: { Accept: "application/json" },
          body: new FormData(form),
        });
        const result: { success: boolean; message: string } = await res.json();
        if (status) status.textContent = result.success ? "Thanks! Your message has been sent." : result.message;
        if (result.success) form.reset();
      } catch {
        if (status) status.textContent = "Network error. Please try again.";
      } finally {
        if (button) button.disabled = false;
      }
    });
  });
</script>
```

The `Accept: application/json` header is what switches the reply to JSON. A successful response looks like this:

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

`data` holds the fields that were stored, without the reserved ones. Errors use `{ "success": false, "message": "..." }`, and the message is written for visitors, so the script shows it as it is. The `redirect` field is ignored for JSON requests, so you can leave it in for visitors without JavaScript.

If your site uses Astro's `<ClientRouter />` for view transitions, bundled scripts run only on the first page load. Wrap the code in `document.addEventListener("astro:page-load", () => { ... })` so it also attaches when someone navigates to the contact page from another page.

## Add Spam Protection

The `botcheck` honeypot is on by default. When it arrives with a value, WebfreeForm returns a normal success response and stores nothing, so the bot gets no signal to adapt to. A content filter also runs on every submission and moves likely spam to the **Spam** tab instead of emailing it.

For more, add [Cloudflare Turnstile](/docs/features/turnstile). Create a widget in Cloudflare with your hostnames (add `localhost` for testing), then put the widget inside the form and load Cloudflare's script:

```astro
<div class="cf-turnstile" data-sitekey={import.meta.env.PUBLIC_TURNSTILE_SITE_KEY}></div>
<button type="submit">Send</button>

<script is:inline src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
```

`is:inline` tells Astro to leave the external script alone instead of trying to bundle it. In the dashboard, open the form's **Spam protection** settings, choose Cloudflare Turnstile under **Captcha** and paste the secret key. If you submit with the script above, call `window.turnstile?.reset()` in the `finally` block, because each token works only once. hCaptcha and reCAPTCHA v3 are also supported; see [spam protection](/docs/features/spam-protection).

## Using React, Vue Or Svelte Islands

If the form is a React, Vue or Svelte component, follow the [React](/docs/frameworks/react), [Vue](/docs/frameworks/vue) or [Svelte](/docs/frameworks/svelte) guide and render it with a client directive, such as `<ContactForm client:visible />`. The endpoint, the fields and the response are the same. For a plain contact form, the `.astro` component above ships less JavaScript.

You also don't need Astro Actions or an API endpoint for this. Both run on the server, so they need on-demand rendering and an adapter. Posting to WebfreeForm keeps the site static.

## Deploy The Astro Site

The form needs nothing from your host, so deploy the way you already do. `astro build` writes the site to `dist/`.

- Netlify: build command `npm run build`, publish directory `dist`.
- Vercel: it detects Astro and uses the same settings.
- Cloudflare Pages: choose the Astro preset, or set `npm run build` and `dist` yourself.
- GitHub Pages: use the official `withastro/action` workflow. For a project site, set `site` to `https://username.github.io` and `base` to `/repo-name`, and include the base in the thank-you URL.

Preview deployments run on other hostnames, such as `my-site.pages.dev` or a Netlify deploy preview address. If you use allowed domains, add the preview hostname you test on (up to 20 domains per form), or test previews with a separate form that has no list.

## Common Problems

- The browser console shows a CORS error. The submit endpoint allows every origin, so a real CORS failure is rare. Check that the URL is exactly `https://api.webfreeform.com/submit`, that an ad blocker isn't blocking it, and that your own Content-Security-Policy lists `https://api.webfreeform.com` under `connect-src` (for `fetch`) and `form-action` (for normal posts).
- It works on localhost but not on the live site. The live domain is missing from **Allowed domains**. The reply is `403 This website is not allowed to use this form. Add it to the form's allowed domains.`
- `429 Too many requests`. One visitor sent more than 20 posts in a minute (and is blocked for an hour if they keep going), the form got more than 120 in a minute, or the account used its monthly submissions. Repeated test runs can trip the first one.
- `Missing access_key`. The hidden input is missing or empty. Check that `.env` is loaded, then restart `astro dev` after changing it.
- `fetch` returns HTML. The `Accept: application/json` header is missing, so the request got a redirect and `fetch` followed it.
- The email went to spam. Mark it as not spam and add the sender to your contacts. See [contact form emails going to spam](/docs/help/emails-in-spam).

Every error message is listed in the [submit API reference](/docs/reference/submit-api#errors).

## FAQ

### Does An Astro Contact Form Need A Server Adapter?

No. The form posts from the visitor's browser to WebfreeForm, so `output: "static"` is enough. You only need an adapter if you want to handle the post in your own Astro code.

### Can I Use The Same Component On Several Pages?

Yes. Each instance gets the same handler, and the script runs once. If two forms sit on the same page, give the inputs different `id` values so each label matches its own field.

### Will Astro Forms Work Without JavaScript?

Yes. The `<script>` only improves the experience. Without it, the browser posts the form and follows the redirect to your thank-you page.

### Is The Access Key Safe In My Git Repository?

Yes. It is public by design and appears in the built HTML. Use allowed domains to stop other sites using it.

## Related

- [Contact form for a static site](/docs/getting-started/static-site-contact-form)
- [JavaScript and AJAX](/docs/forms/javascript) for JSON bodies and error handling
- [Hugo](/docs/frameworks/hugo), [Eleventy](/docs/frameworks/eleventy) and [plain HTML form to email](/docs/frameworks/plain-js) guides
- [FAQ and troubleshooting](/docs/help/faq)
