---
title: Hugo Contact Form
description: Add a Hugo contact form with a partial, a shortcode and a key in hugo.toml. Submissions reach your email with no server code. Turnstile and deploy notes.
section: Framework guides
order: 8
navTitle: Hugo
seoTitle: Hugo Contact Form Without A Backend | WebfreeForm
updated: 2026-12-13
---

A Hugo contact form needs somewhere to send its data, because Hugo builds static HTML and has no server to process a post. This guide adds the form as a Hugo partial that posts to WebfreeForm, keeps the access key in `hugo.toml` and lets you drop the form into any Markdown page with a shortcode. Each submission is stored in your dashboard and emailed to your verified recipients. The form works without JavaScript, and an optional script keeps visitors on the page.

[Get a free access key](https://app.webfreeform.com/login?signup=1): sign up, create a form and copy the key from the Setup tab. The Free plan includes 500 submissions a month.

## How A Hugo Form Sends Email

Hugo turns your templates and content into HTML files, and your host serves those files as they are. Nothing runs when a visitor presses Send, so the form's `action` points at `https://api.webfreeform.com/submit`. The browser posts the fields there directly. In this guide the form comes from three parts: the key in `hugo.toml`, the markup in a partial and a shortcode that places it in your Markdown.

WebfreeForm checks the access key, runs the spam checks, stores the submission and queues the notification email. For a normal post it replies with a `303` redirect to your thank-you page. For a `fetch` request that asks for JSON, it replies with JSON instead.

<figure class="wff-figure"><img src="/images/docs/frameworks/hugo/hugo-partial-to-endpoint-flow-1600.webp" srcset="/images/docs/frameworks/hugo/hugo-partial-to-endpoint-flow-800.webp 800w, /images/docs/frameworks/hugo/hugo-partial-to-endpoint-flow-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Hugo contact form built from hugo.toml, a partial and a shortcode, posting to /submit and arriving in an inbox" width="1600" height="900" loading="lazy" decoding="async"><figcaption>The config holds the key, the partial holds the markup, and the shortcode puts it in Markdown.</figcaption></figure>

## Store The Key In Your Site Config

Add the key to `hugo.toml` (or `config.toml` on older sites) under `params`:

```toml
baseURL = "https://example.com/"
title = "Example"

[params]
  wff_access_key = "YOUR_ACCESS_KEY"
```

The access key is public by design. It only lets someone send to your form. It cannot read submissions or change settings, so it is fine in your repository and in the built HTML. Keeping it in `params` means you change it in one place, and a staging config can point at a separate test form.

Because anyone can read the key from your page source, lock the form to your site. In the form's **Allowed domains** settings, add `example.com`. That accepts `example.com` and `www.example.com`, and `*.example.com` accepts every subdomain as well. Posts from any other website get `403 This website is not allowed to use this form. Add it to the form's allowed domains.` `localhost` and `127.0.0.1` are always accepted, so `hugo server` keeps working.

## Create The Hugo Form Partial

Create `layouts/_partials/contact-form.html`. Sites built before Hugo 0.146 use `layouts/partials/`, and Hugo still reads that folder.

```html
<form action="https://api.webfreeform.com/submit" method="POST" data-wff>
  <input type="hidden" name="access_key" value="{{ site.Params.wff_access_key }}">
  <input type="hidden" name="redirect" value="{{ "thanks/" | absURL }}">
  <input type="hidden" name="subject" value="New message from {{ site.Title }}">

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

Use it in any layout:

```html
{{ partial "contact-form.html" . }}
```

A few notes on the fields:

- `email` becomes the Reply-To of the notification, so you can reply to the visitor straight from your inbox.
- `name` appears in the default subject line. The hidden `subject` field above replaces that default.
- `botcheck` is the honeypot. Keep it hidden and empty. See [spam protection](/docs/features/spam-protection).
- Any other input with a `name`, such as a `<select name="topic">`, arrives in the email as a label and a value.

## Put The Form In A Markdown Page With A Shortcode

Hugo does not run partials from inside Markdown content, and its Markdown renderer drops raw HTML by default, so pasting the form into `content/contact.md` gives you an `<!-- raw HTML omitted -->` comment instead of a form. A shortcode solves both. Create `layouts/_shortcodes/contact-form.html` (or `layouts/shortcodes/` on older sites) containing one line:

```html
{{ partial "contact-form.html" . }}
```

Then write this wherever the form should appear in the Markdown file:

```markdown
{{< contact-form >}}
```

Inside a shortcode, `.` is the shortcode itself, not the page. The partial only reads `site` values, so that does not matter here. If you later need page data in the form, pass `.Page` instead.

## Add A Thank-You Page

Without JavaScript, the browser follows the redirect after the post. The `redirect` field uses `absURL`, which builds a full URL from your `baseURL`. WebfreeForm only follows a `redirect` that is an absolute URL on the same host as the page that sent the form, so `baseURL` must match the domain your site is served from.

Create `content/thanks.md`:

```markdown
---
title: "Thanks for your message"
sitemap:
  disable: true
---

We have your message and will reply within two working days.
```

Add `<meta name="robots" content="noindex">` for this page in your head partial if you don't want it in search results.

`hugo server` rewrites `baseURL` to `http://localhost:1313/`, so the redirect also works while you test locally. If the `redirect` value is ignored, WebfreeForm uses the redirect saved in the form's settings, then its own thank-you page. The message is accepted either way. See [redirects and thank-you pages](/docs/forms/redirects).

## Submit The Hugo Form Without A Page Reload

To show the result inline, add this script once, for example in your footer partial or `baseof.html`. The form keeps its `action`, so it still works if the script fails to load.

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

The `Accept: application/json` header asks for a JSON reply instead of the redirect. A success looks like `{ "success": true, "message": "Form submitted successfully", "data": { ... }, "body": { ... } }`, where `data` holds the stored fields without the reserved ones. An error looks like `{ "success": false, "message": "..." }`, and the message is safe to show to visitors. With JSON there is no redirect, so the `redirect` field has no effect.

## Protect The Form From Spam

The honeypot is on by default and silently drops bots that tick `botcheck`. A content filter also runs on every submission and moves likely spam to the **Spam** tab without emailing it.

To add [Cloudflare Turnstile](/docs/features/turnstile), create a widget in Cloudflare with your hostnames (and `localhost` for testing), then put the site key in `hugo.toml`:

```toml
[params]
  wff_access_key = "YOUR_ACCESS_KEY"
  turnstile_site_key = "YOUR_TURNSTILE_SITE_KEY"
```

Add the widget inside the form in the partial, just above the button, and load Cloudflare's script:

```html
{{ with site.Params.turnstile_site_key }}
  <div class="cf-turnstile" data-sitekey="{{ . }}"></div>
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
{{ end }}
```

The `with` block means the widget only appears once you set a site key. In the WebfreeForm dashboard, open the form's **Spam protection** settings, choose Cloudflare Turnstile under **Captcha** and paste the secret key. hCaptcha and reCAPTCHA v3 work the same way with their own widgets.

## Deploy Your Hugo Site

The form needs nothing from your host. Build with `hugo` and publish the `public` folder.

- GitHub Pages: use the Hugo workflow from Hugo's documentation, which builds with GitHub Actions and publishes the result.
- Netlify: build command `hugo`, publish directory `public`, and set `HUGO_VERSION` so the build uses the same version as your machine.
- Cloudflare Pages: choose the Hugo preset and set `HUGO_VERSION` as an environment variable.
- Vercel: choose the Hugo preset, or set the build command and output directory yourself.

Preview builds run on different hostnames and often have a different `baseURL`. If a preview's redirect is ignored, that is the reason. Add the preview hostname to allowed domains while you test, or use a separate test form for previews.

## Common Problems

- The browser shows a CORS error. The submit endpoint allows every origin, so check the URL is exactly `https://api.webfreeform.com/submit`. If your site sends a Content-Security-Policy, allow `https://api.webfreeform.com` in `connect-src` and `form-action`. Ad blockers can also block the request.
- It works on `localhost` but not on the live site. Add the live domain to **Allowed domains**; localhost is always accepted, which hides the problem until you deploy.
- The redirect is ignored. Check that `baseURL` uses the same host as the live site. `www.example.com` and `example.com` are different hosts.
- `Missing access_key. Add a hidden access_key field to your form.` The `params` key name in the config doesn't match the one in the partial, so the value rendered empty. View the page source to check.
- `429 Too many requests`. One visitor sent more than 20 posts in a minute (that address is blocked for an hour if it keeps going), the form got more than 120 in a minute, or your account reached its monthly limit. See [pricing](/pricing).
- The notification lands in junk. Mark it as not spam and add the sender to your contacts; see [contact form emails going to spam](/docs/help/emails-in-spam).

The [submit API reference](/docs/reference/submit-api#errors) lists every error message.

## FAQ

### Can A Hugo Form Work Without JavaScript?

Yes. The partial is a normal HTML form. The script only adds an inline message; without it, the browser posts the form and follows the redirect.

### Does This Work With Any Hugo Theme?

Yes. The partial lives in your own `layouts` folder, which takes priority over the theme's, and the markup uses no theme classes. Add your theme's classes to the inputs and button to match its style.

### Can I Have Several Hugo Forms With One Key?

You can, but a separate form per purpose is easier to manage. Each form has its own key, recipients and settings, and the subject line tells them apart in your inbox.

### Is It Safe To Commit The Access Key?

Yes. The key is public by design and ends up in the built HTML anyway. Allowed domains stop other sites from using it.

## Related

- [Contact form for a static site](/docs/getting-started/static-site-contact-form)
- [Jekyll and GitHub Pages contact form](/docs/frameworks/jekyll) and [Eleventy contact form](/docs/frameworks/eleventy)
- [Field reference](/docs/forms/reserved-fields)
- [FAQ and troubleshooting](/docs/help/faq)
