---
title: Jekyll And GitHub Pages Contact Form
description: Add a Jekyll contact form with an include and a key in _config.yml, or paste plain HTML into any GitHub Pages site. Submissions reach your email.
section: Framework guides
order: 9
navTitle: Jekyll And GitHub Pages
seoTitle: Jekyll And GitHub Pages Contact Form | WebfreeForm
updated: 2026-12-13
---

A Jekyll contact form has to post somewhere other than your own site, because Jekyll builds static files and GitHub Pages can only serve them. This guide points the form at WebfreeForm. Each submission is stored in your dashboard and emailed to your verified recipients, and you write no server code.

The first section works for any GitHub Pages site, Jekyll or not. The rest builds the Jekyll version, with the key in `_config.yml`, the form in an include and a thank-you page that works locally and on project sites.

[Get a free access key](https://app.webfreeform.com/login?signup=1): sign up, create a form and copy the key from the Setup tab. The Free plan includes 500 submissions a month.

## How A Jekyll Form Reaches Your Inbox

Jekyll renders your layouts, includes and Markdown into plain HTML at build time. In this guide the key comes from `_config.yml` and the form markup from an include. When a visitor presses Send there is no Jekyll process running, and GitHub Pages won't run code, so the browser posts the fields to `https://api.webfreeform.com/submit` instead.

WebfreeForm checks the access key and the spam rules, stores the submission and queues the email. For a normal post it answers with a `303` redirect to your thank-you page. For a `fetch` request that asks for JSON it answers with JSON.

<figure class="wff-figure"><img src="/images/docs/frameworks/jekyll/jekyll-github-pages-contact-form-flow-1600.webp" srcset="/images/docs/frameworks/jekyll/jekyll-github-pages-contact-form-flow-800.webp 800w, /images/docs/frameworks/jekyll/jekyll-github-pages-contact-form-flow-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Jekyll contact form flow: _config.yml and an include build a GitHub Pages form that posts to a form backend and your inbox" width="1600" height="900" loading="lazy" decoding="async"><figcaption>GitHub Pages serves the form; the post goes straight from the visitor's browser to the form backend.</figcaption></figure>

## A GitHub Pages Contact Form In Plain HTML

If your Pages site is hand-written HTML, paste this into the page and replace the key and the domain:

```html
<form action="https://api.webfreeform.com/submit" method="POST">
  <input type="hidden" name="access_key" value="YOUR_ACCESS_KEY">
  <input type="hidden" name="redirect" value="https://username.github.io/thanks.html">

  <label for="cf-email">Email</label>
  <input id="cf-email" type="email" name="email" required>

  <label for="cf-message">Message</label>
  <textarea id="cf-message" name="message" required></textarea>

  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" autocomplete="off">
  <button type="submit">Send</button>
</form>
```

Use your custom domain in `redirect` if the site has one. The redirect must be an absolute URL on the same host as the page with the form. On a project site such as `username.github.io/my-repo/`, include the repository path: `https://username.github.io/my-repo/thanks.html`.

## Store The Key In `_config.yml`

```yaml
title: "Example"
url: "https://example.com"   # or https://username.github.io
baseurl: ""                  # "/my-repo" for a project site
wff_access_key: "YOUR_ACCESS_KEY"
```

With the classic GitHub Pages build, `site.url` is filled in for you from the repository settings. With a GitHub Actions build, or any other host, set `url` yourself.

The key is public by design. It only lets someone send to your form. It cannot read submissions or change settings, so it is safe in a public repository. Because anyone can copy it from your page source, add your domain to the form's **Allowed domains** settings. `example.com` accepts `example.com` and `www.example.com`; `username.github.io` covers your user site and every project site under it. Posts from other websites get a `403`. `localhost` and `127.0.0.1` are always accepted, so `jekyll serve` keeps working.

## Create The Jekyll Form Include

Create `_includes/contact-form.html`:

```liquid
{% capture default_subject %}New message from {{ site.title }}{% endcapture %}
<form action="https://api.webfreeform.com/submit" method="POST" data-wff>
  <input type="hidden" name="access_key" value="{{ site.wff_access_key }}">
  <input type="hidden" name="redirect" value="{{ '/thanks/' | absolute_url }}">
  <input type="hidden" name="subject" value="{{ include.subject | default: default_subject }}">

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

Include it in any page or layout, Markdown included:

```liquid
{% include contact-form.html %}
```

The `capture` line at the top builds the default subject from your site title. Includes take parameters, so one file can serve several pages. On a quote page, for example, pass a different subject line:

```liquid
{% include contact-form.html subject="New quote request" %}
```

The `email` field becomes the Reply-To of the notification. `name` appears in the default subject line, which the hidden `subject` field replaces. `botcheck` is the honeypot; see [spam protection](/docs/features/spam-protection). Any other input with a `name` arrives in the email as a label and a value.

## Add A Thank-You Page

Create `thanks.md` in the site root:

```markdown
---
layout: default
title: Thanks for your message
permalink: /thanks/
sitemap: false
---

We have your message and will reply within two working days.
```

`absolute_url` prefixes the path with `site.url` and `site.baseurl`, so project sites served from `username.github.io/my-repo/` get the right address. `jekyll serve` sets `site.url` to `http://localhost:4000` in development, so the redirect works locally too. `sitemap: false` keeps the page out of the sitemap when you use `jekyll-sitemap`.

If WebfreeForm ignores the `redirect` value, it uses the redirect saved in the form's settings, then its own thank-you page. The message is accepted in every case. See [redirects and thank-you pages](/docs/forms/redirects).

## Submit The Jekyll Form Without A Page Reload

Add this script once, for example at the end of `_layouts/default.html`. The form keeps its `action`, so it still works without JavaScript.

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

The `Accept: application/json` header switches the reply from a redirect to JSON. A success is `{ "success": true, "message": "Form submitted successfully", "data": { ... }, "body": { ... } }`, with the stored fields in `data`. An error is `{ "success": false, "message": "..." }`, written so you can show it to the visitor as it is. The `redirect` field has no effect on JSON requests.

## Protect Your GitHub Pages Contact Form From Spam

The honeypot is on by default. A content filter also checks every submission and moves likely spam to the **Spam** tab instead of emailing it.

For a captcha, [Cloudflare Turnstile](/docs/features/turnstile) works on GitHub Pages because the check happens on WebfreeForm's side. Create a widget in Cloudflare with your hostnames (add `localhost` for testing), put the site key in `_config.yml` as `turnstile_site_key`, and add this inside the form in the include, above the button:

```liquid
{% if site.turnstile_site_key %}
  <div class="cf-turnstile" data-sitekey="{{ site.turnstile_site_key }}"></div>
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
{% endif %}
```

Then, in the form's **Spam protection** settings, choose Cloudflare Turnstile under **Captcha** and paste the secret key. hCaptcha and reCAPTCHA v3 are supported too.

## Deploy The Jekyll Site

- GitHub Pages, classic build: push to the publishing branch. GitHub builds with its own pinned Jekyll 3 and a fixed plugin list. The include, the filters and the front matter on this page all work there.
- GitHub Pages with Actions: use the Jekyll starter workflow if you need Jekyll 4 or other plugins. Set `url` in `_config.yml`, because the workflow only passes the base path.
- Netlify or Cloudflare Pages: build command `jekyll build` (or `bundle exec jekyll build`), output directory `_site`.

Changing `_config.yml` needs a restart of `jekyll serve`; it does not reload config changes.

## Common Problems

- The console shows a CORS error. The submit endpoint allows every origin, so check the URL is exactly `https://api.webfreeform.com/submit` and that an ad blocker isn't blocking it. If you add a Content-Security-Policy, allow `https://api.webfreeform.com` in `connect-src` and `form-action`.
- It works on `localhost` but not on GitHub Pages. Add the live host, such as `username.github.io` or your custom domain, to **Allowed domains**.
- The redirect is ignored. The redirect host must match the page's host exactly. On a project site, check that `baseurl` is set so `absolute_url` includes the repository path.
- `Missing access_key. Add a hidden access_key field to your form.` The `wff_access_key` setting is missing or misspelt, or `jekyll serve` was started before you added it.
- `429 Too many requests`. One visitor sent more than 20 posts in a minute (and is blocked for an hour if they keep going), the form got more than 120 in a minute, or the account reached its monthly limit. See [pricing](/pricing).
- The email went to junk. Mark it as not spam and add the sender to your contacts. See [contact form emails going to spam](/docs/help/emails-in-spam).

Every error message is listed in the [submit API reference](/docs/reference/submit-api#errors).

## FAQ

### Can GitHub Pages Send Form Emails By Itself?

No. GitHub Pages only serves files, so it can't receive a form post or send mail. A form backend such as WebfreeForm receives the post and sends the email.

### Does This Jekyll Form Work With Any Theme?

Yes. Your own `_includes` folder takes priority over the theme's, and the markup uses no theme classes. Add the theme's classes to style it.

### How Do I Add More Fields To A Jekyll Form?

Add inputs inside the include, each with a `name`, such as `<select name="topic">` or `<input name="phone" type="tel">`. Every named field appears in the email and the dashboard with its name as the label. Browsers skip unticked checkboxes, and file inputs are ignored until uploads ship (coming soon).

### Will It Work Without JavaScript?

Yes. The form posts normally and the browser follows the redirect. The script only adds an inline message.

### Is The Access Key Safe In A Public Repository?

Yes. It is public by design and appears in the built HTML. Use allowed domains so only your site can use it.

## Related

- [Contact form for a static site](/docs/getting-started/static-site-contact-form)
- [Hugo contact form](/docs/frameworks/hugo) and [Eleventy contact form](/docs/frameworks/eleventy)
- [Field reference](/docs/forms/reserved-fields)
- [FAQ and troubleshooting](/docs/help/faq)
