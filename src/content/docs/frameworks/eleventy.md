---
title: Eleventy (11ty) Contact Form
description: Add an Eleventy (11ty) contact form with a Nunjucks include and global data. Submissions reach your email with no server code. Turnstile and deploy notes.
section: Framework guides
order: 10
navTitle: Eleventy (11ty)
seoTitle: Eleventy (11ty) Contact Form Without A Backend | WebfreeForm
updated: 2026-12-13
---

An Eleventy (11ty) contact form needs an outside service to receive its posts, because Eleventy outputs static HTML and nothing runs on your host when someone presses Send. This guide adds the form as a Nunjucks include that posts to WebfreeForm, with the access key in global data. Each submission is stored in your dashboard and emailed to your verified recipients. The form works without JavaScript, and an optional script shows the result inline.

[Get a free access key](https://app.webfreeform.com/login?signup=1): sign up, create a form and copy the key from the Setup tab. The Free plan includes 500 submissions a month.

## How A Jamstack Contact Form Works

On a Jamstack site the pages are prebuilt files, and anything dynamic goes through an API. A contact form is the usual first case. Eleventy builds the form from an include, fills in the access key from global data and writes plain HTML at build time. When a visitor presses Send, the browser posts the fields to `https://api.webfreeform.com/submit`.

WebfreeForm checks the access key and the spam rules, stores the submission and queues the email. For a normal post it replies with a `303` redirect to your thank-you page. For a `fetch` request that asks for JSON it replies with JSON, and your script shows a message on the page.

<figure class="wff-figure"><img src="/images/docs/frameworks/eleventy/eleventy-nunjucks-include-contact-form-1600.webp" srcset="/images/docs/frameworks/eleventy/eleventy-nunjucks-include-contact-form-800.webp 800w, /images/docs/frameworks/eleventy/eleventy-nunjucks-include-contact-form-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Eleventy contact form build: site.json and contact-form.njk render static HTML that posts to WebfreeForm, which sends email" width="1600" height="900" loading="lazy" decoding="async"><figcaption>Global data and an include become plain HTML; the post goes from the browser to WebfreeForm.</figcaption></figure>

## Store The Key In Global Data

Create `_data/site.json` inside your input directory:

```json
{
  "title": "Example",
  "url": "https://example.com",
  "wffAccessKey": "YOUR_ACCESS_KEY"
}
```

Every template can now read `site.title`, `site.url` and `site.wffAccessKey`.

The key is public by design. It only lets someone send to your form. It cannot read submissions or change settings, so it is fine in your repository and in the built HTML. Keeping it in global data means one place to change it, and a different value for a staging build if you want one.

Since anyone can copy the key from your page source, lock the form to your site. In the form's **Allowed domains** settings, add `example.com`. That accepts `example.com` and `www.example.com`, and `*.example.com` also accepts subdomains. Posts from other websites get `403 This website is not allowed to use this form. Add it to the form's allowed domains.` `localhost` and `127.0.0.1` are always accepted, so the Eleventy dev server keeps working.

## Build The Eleventy Contact Form Include

Create `_includes/contact-form.njk`:

```html
<form action="https://api.webfreeform.com/submit" method="POST" data-wff>
  <input type="hidden" name="access_key" value="{{ site.wffAccessKey }}">
  <input type="hidden" name="redirect" value="{{ site.url }}/thanks/">
  <input type="hidden" name="subject" value="New message from {{ site.title }}">

  <label for="cf-name">Name</label>
  <input id="cf-name" name="name" autocomplete="name" required>

  <label for="cf-email">Email</label>
  <input id="cf-email" type="email" name="email" autocomplete="email" required>

  <label for="cf-message">Message</label>
  <textarea id="cf-message" name="message" rows="5" required></textarea>

  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" autocomplete="off">
  <button type="submit">Send</button>
  <p data-status role="status" aria-live="polite"></p>
</form>
```

Include it in a page or layout:

```html
{% include "contact-form.njk" %}
```

The same line works in Markdown pages. Eleventy runs Markdown through Liquid by default, and the include only uses `{{ }}` output tags, which Liquid reads the same way. If you add Nunjucks-only syntax to the include later, set `templateEngineOverride: njk,md` in that page's front matter.

The `email` field becomes the Reply-To of the notification, so you can answer from your inbox. `name` appears in the default subject line, which the hidden `subject` field replaces. `botcheck` is the honeypot; see [spam protection](/docs/features/spam-protection). Any other input with a `name` arrives in the email as a label and a value.

## Add A Thank-You Page

Create `thanks.md`:

```markdown
---
title: Thanks for your message
permalink: /thanks/
eleventyExcludeFromCollections: true
---

We have your message and will reply within two working days.
```

`eleventyExcludeFromCollections` keeps the page out of collections, which usually also keeps it out of a sitemap built from `collections.all`.

WebfreeForm follows the `redirect` field only when it is an absolute URL on the same host as the page that sent the form. With `site.url` set to your live domain, that holds in production.

The local dev server (`npx @11ty/eleventy --serve`) runs on `http://localhost:8080`, a different host, so during local tests the `redirect` value is ignored and WebfreeForm uses the redirect saved in the form's settings, then its own thank-you page. To redirect locally as well, replace `site.json` with `_data/site.js` and pick the URL by run mode:

```js
// _data/site.js (Eleventy 3; on Eleventy 2 use module.exports = { ... })
export default {
  title: "Example",
  url: process.env.ELEVENTY_RUN_MODE === "serve" ? "http://localhost:8080" : "https://example.com",
  wffAccessKey: "YOUR_ACCESS_KEY",
};
```

Eleventy sets `ELEVENTY_RUN_MODE` to `build`, `serve` or `watch`. See [redirects and thank-you pages](/docs/forms/redirects) for the full rule.

## Submit The 11ty Form Without A Page Reload

Add this script once, for example in your base layout. The form keeps its `action`, so it still works without JavaScript.

```html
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
        status.textContent = result.success ? "Thanks! Your message has been sent." : result.message;
        if (result.success) form.reset();
      } catch {
        status.textContent = "Network error. Please try again.";
      } finally {
        button.disabled = false;
        if (window.turnstile) window.turnstile.reset();
      }
    });
  });
</script>
```

`Accept: application/json` asks for JSON instead of a redirect. A success is `{ "success": true, "message": "Form submitted successfully", "data": { ... }, "body": { ... } }`, where `data` holds the stored fields without the reserved ones. An error is `{ "success": false, "message": "..." }`, and the message is written for visitors. The `redirect` field is ignored for JSON requests.

## Protect The Form From Spam

The honeypot is on by default. A content filter also checks every submission and moves likely spam to the **Spam** tab instead of emailing it.

To add [Cloudflare Turnstile](/docs/features/turnstile), create a widget in Cloudflare with your hostnames (and `localhost` for testing), add `"turnstileSiteKey": "YOUR_TURNSTILE_SITE_KEY"` to `site.json`, and put this inside the form in the include, above the button:

```html
{% if site.turnstileSiteKey %}
  <div class="cf-turnstile" data-sitekey="{{ site.turnstileSiteKey }}"></div>
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
{% endif %}
```

That `if` block is valid in both Nunjucks and Liquid. Then, in the form's **Spam protection** settings, choose Cloudflare Turnstile under **Captcha** and paste the secret key. hCaptcha and reCAPTCHA v3 are supported too.

## Deploy The Eleventy Site

The form needs nothing from your host. Eleventy writes the site to `_site` by default.

- Netlify: build command `npx @11ty/eleventy`, publish directory `_site`.
- Cloudflare Pages: choose the Eleventy preset, or set the same command and folder.
- Vercel: it detects Eleventy and uses the same settings.
- GitHub Pages: build with a GitHub Actions workflow and upload `_site`. For a project site, set Eleventy's `pathPrefix` and include it in `site.url` so the thank-you URL is right.

Preview deployments use their own hostnames. Add the preview host to allowed domains while you test, or point previews at a separate test form.

## Common Problems

- The console shows a CORS error. The submit endpoint allows every origin, so check the URL is exactly `https://api.webfreeform.com/submit` and that an ad blocker isn't blocking it. If your host sends a Content-Security-Policy, allow `https://api.webfreeform.com` in `connect-src` and `form-action`.
- It works on `localhost` but not when deployed. Add the live domain to **Allowed domains**.
- The redirect is ignored. `site.url` must use the same host as the page, including `www.` if your site uses it, and it must start with `https://`.
- `Missing access_key. Add a hidden access_key field to your form.` The data file is outside your input directory, or the property name doesn't match. View the built HTML to check the value.
- `429 Too many requests`. One visitor sent more than 20 posts in a minute (and is blocked for an hour if they keep going), the form got more than 120 in a minute, or the account reached its monthly limit. See [pricing](/pricing).
- The email went to junk. Mark it as not spam and add the sender to your contacts. See [contact form emails going to spam](/docs/help/emails-in-spam).

Every error message is listed in the [submit API reference](/docs/reference/submit-api#errors).

## FAQ

### Do I Need A Serverless Function For An 11ty Contact Form?

No. The form posts from the browser to WebfreeForm, so you don't need Netlify Functions, Cloudflare Workers or any other code of your own.

### Can I Use Liquid Instead Of Nunjucks?

Yes. The markup is plain HTML with a few output tags, so you can save it as `_includes/contact-form.liquid` and include it from Liquid templates with `{% include "contact-form.liquid" %}`. Nothing else changes.

### How Do I Add More Fields?

Add inputs inside the include, each with a `name`, such as `<select name="topic">` or `<input name="company">`. Every named field appears in the email and the dashboard, labelled with its name. Browsers skip unticked checkboxes, and file inputs are ignored until uploads ship (coming soon).

### Will The Form Work Without JavaScript?

Yes. The browser posts the form and follows the redirect. The script only adds an inline message.

### Is The Access Key Safe In My Repository?

Yes. It is public by design and appears in the built HTML. Allowed domains stop other sites from using it.

## Related

- [Contact form for a static site](/docs/getting-started/static-site-contact-form)
- [Hugo contact form](/docs/frameworks/hugo) and [Jekyll and GitHub Pages contact form](/docs/frameworks/jekyll)
- [Field reference](/docs/forms/reserved-fields)
- [FAQ and troubleshooting](/docs/help/faq)
