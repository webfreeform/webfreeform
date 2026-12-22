---
title: SvelteKit Contact Form
description: A SvelteKit contact form with Svelte 5 runes, TypeScript and progressive enhancement. Works on static sites and sends every message to your email.
section: Framework guides
order: 6
navTitle: Svelte And SvelteKit
seoTitle: "SvelteKit Contact Form With Svelte 5 | WebfreeForm"
updated: 2026-12-13
---

This SvelteKit contact form uses Svelte 5 runes and sends each message to your inbox and your WebfreeForm dashboard, with no form action or server route of your own. It is a real HTML form, so it still works before JavaScript loads, and when JavaScript is ready it submits with `fetch` and shows the result on the page. It works with `adapter-static` and with any server adapter, and the component itself runs in plain Svelte apps too.

## Before You Start

[Create a free account](https://app.webfreeform.com/login?signup=1), add a form and copy its access key from the Setup tab. Add your email address as a recipient on the form and confirm it, because WebfreeForm only sends notifications to verified addresses.

## How Progressive Enhancement Works Here

The form has `action="https://api.webfreeform.com/submit"` and `method="POST"`. Without JavaScript, the browser posts it like any HTML form, and WebfreeForm sends the visitor to your thank-you page with a `303` redirect.

With JavaScript, an `onsubmit` handler cancels that post and sends the same `FormData` with `fetch` and an `Accept: application/json` header. WebfreeForm replies with JSON, and the component shows a success or error message without leaving the page.

In both cases the request comes from the visitor's browser. WebfreeForm checks the access key, allowed domains, honeypot and any captcha, queues the submission and emails it a moment later.

<figure class="wff-figure"><img src="/images/docs/frameworks/svelte/sveltekit-progressive-enhancement-form-1600.webp" srcset="/images/docs/frameworks/svelte/sveltekit-progressive-enhancement-form-800.webp 800w, /images/docs/frameworks/svelte/sveltekit-progressive-enhancement-form-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="SvelteKit form with progressive enhancement: with JavaScript an inline message shows, without it a thank-you page loads." width="1600" height="900" loading="lazy" decoding="async"><figcaption>The same form works both ways. JavaScript only changes where the visitor sees the result.</figcaption></figure>

## Keep The Key In $env/static/public

Add the key and your site's address to `.env`:

```bash
PUBLIC_WFF_ACCESS_KEY=YOUR_ACCESS_KEY
PUBLIC_SITE_URL=https://example.com
```

SvelteKit only lets browser code import variables that start with `PUBLIC_`. `$env/static/public` writes their values in at build time, which suits a static site. Use `$env/dynamic/public` if you need to change them on a running server without rebuilding.

The access key is public by design. It can only send submissions to your form, and it can't read submissions or change settings. If someone abuses it, pause the form, add allowed domains or create a new form. Never put real secrets, like a Turnstile secret key, in a `PUBLIC_` variable; that one goes only into the WebfreeForm dashboard.

## Response Types

```ts
// src/lib/webfreeform.ts
export type SubmitResponse =
  | {
      success: true;
      message: string; // "Form submitted successfully"
      data: Record<string, string>;
      body: { message: string; data: Record<string, string> };
    }
  | { success: false; message: string };
```

The `body` copy keeps code written for the Web3Forms shape working; checking `success` is enough. Every failure has a `message` meant for visitors, such as `Too many requests. Please wait a while and try again.`, so you can show it as it is. The full list is in the [JavaScript and AJAX reference](/docs/forms/javascript#error-responses).

## The SvelteKit Contact Form Component

```svelte
<!-- src/lib/ContactForm.svelte -->
<script lang="ts">
  import { PUBLIC_WFF_ACCESS_KEY, PUBLIC_SITE_URL } from "$env/static/public";
  import type { SubmitResponse } from "$lib/webfreeform";

  type Status = "idle" | "sending" | "sent" | "error";

  let status = $state<Status>("idle");
  let errorMessage = $state("");
  const sending = $derived(status === "sending");

  async function handleSubmit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault();
    if (sending) return;
    const form = event.currentTarget;
    status = "sending";

    try {
      const res = await fetch(form.action, {
        method: "POST",
        headers: { Accept: "application/json" },
        body: new FormData(form),
      });
      const result = (await res.json()) as SubmitResponse;
      if (result.success) {
        status = "sent";
        form.reset();
      } else {
        status = "error";
        errorMessage = result.message;
      }
    } catch {
      status = "error";
      errorMessage = "We couldn't reach the server. Please try again.";
    }
  }
</script>

<form action="https://api.webfreeform.com/submit" method="POST" onsubmit={handleSubmit}>
  <input type="hidden" name="access_key" value={PUBLIC_WFF_ACCESS_KEY} />
  <input type="hidden" name="redirect" value={`${PUBLIC_SITE_URL}/thanks`} />
  <input type="hidden" name="subject" value="New message from the website" />

  <label for="cf-name">Name</label>
  <input id="cf-name" name="name" autocomplete="name" required />

  <label for="cf-email">Email</label>
  <input id="cf-email" type="email" name="email" autocomplete="email" required />

  <label for="cf-message">Message</label>
  <textarea id="cf-message" name="message" rows="5" required></textarea>

  <!-- Honeypot: hidden from people, filled in by simple bots -->
  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" autocomplete="off" />

  <button type="submit" disabled={sending}>{sending ? "Sending..." : "Send message"}</button>

  <p role="status" aria-live="polite">
    {#if status === "sent"}Thanks! Your message has been sent.{:else if status === "error"}{errorMessage}{/if}
  </p>
</form>
```

Use it on a route such as `src/routes/contact/+page.svelte`:

```svelte
<script lang="ts">
  import ContactForm from "$lib/ContactForm.svelte";
</script>

<h1>Contact us</h1>
<ContactForm />
```

And create `src/routes/thanks/+page.svelte` for visitors who submit without JavaScript.

Some notes on the code:

- `$state` makes `status` and `errorMessage` reactive, and `$derived` keeps `sending` in step with `status`. Svelte 5 uses the plain `onsubmit` attribute rather than `on:submit`.
- `event.currentTarget` is read before the first `await`, while it still points at the form.
- The `email` field becomes the Reply-To of your notification email. The hidden `subject` sets its subject line and is never shown as content. See the [hidden form fields reference](/docs/forms/reserved-fields).
- On Svelte 4, use plain `let` variables and `on:submit|preventDefault={handleSubmit}`.

## Why Not use:enhance Or A Form Action?

SvelteKit's `use:enhance` is built for SvelteKit's own form actions. It posts to an action in your app and expects SvelteKit's action result back, so it doesn't fit a form that posts to another site. The `onsubmit` handler above gives the same progressive enhancement for an external endpoint.

Posting from a `+page.server.ts` action to WebfreeForm is also a poor fit:

- Server requests carry no `Origin`, so a form with allowed domains rejects them with `403` unless you turn on **Allow server-side posts**.
- Every visitor would share your server's IP. The per-IP limit is 20 submissions a minute, and going over it repeatedly blocks that IP for an hour.
- A site built with `adapter-static` has no server to run the action.

For server-to-server use, the [Submissions API](/docs/reference/submissions-api) can create submissions with a secret API key.

## The Redirect Field And Prerendering

WebfreeForm follows `redirect` only when it is an absolute `http` or `https` URL on the same host as the page that sent the form. Otherwise it falls back to the redirect saved in the form's settings, and then to its own thank-you page. See [redirect after form submit](/docs/forms/redirects).

That is why the example builds the URL from `PUBLIC_SITE_URL` rather than from `page.url`. During prerendering, SvelteKit renders pages with a placeholder origin, not your real domain, so a URL built from `page.url` would point at the wrong host and be ignored. Set `PUBLIC_SITE_URL` to the live address, including `www.` if your site uses it.

## Allowed Domains

When the site is live, add its domain in the form's **Allowed domains** setting. `example.com` also covers `www.example.com`; `*.example.com` covers every subdomain. `localhost` and `127.0.0.1` are always accepted, so `vite dev` keeps working.

## Spam Protection With Turnstile

The honeypot catches simple bots. For more, add Cloudflare Turnstile. Load the script with `<svelte:head>` and put the widget inside the form:

```svelte
<svelte:head>
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
</svelte:head>

<!-- inside the <form>, above the button -->
<div class="cf-turnstile" data-sitekey={PUBLIC_TURNSTILE_SITE_KEY}></div>
```

Import `PUBLIC_TURNSTILE_SITE_KEY` from `$env/static/public` next to the access key; the site key is public as well.

The widget adds a hidden `cf-turnstile-response` input, which `new FormData(form)` and a plain post both include. Tokens work once, so call `window.turnstile?.reset()` after each `fetch` attempt. If the widget doesn't appear after a client-side navigation, render it with `turnstile.render()` inside `onMount`. Then choose Cloudflare Turnstile in the form's spam protection settings and paste the secret key. See [Cloudflare Turnstile setup](/docs/features/turnstile) and [form spam protection](/docs/features/spam-protection).

## Accessibility

- Every input has a `<label>` with matching `for` and `id`.
- The status paragraph is always rendered with `role="status"` and `aria-live="polite"`, so screen readers announce the result.
- The button is disabled and relabelled while sending.
- The honeypot is hidden with `display:none` and `tabindex="-1"`, so keyboard users never reach it.
- Without JavaScript, the browser's own validation and the thank-you page still give clear feedback.

## Deploying

- **Vercel**: `adapter-auto` detects Vercel. Add `PUBLIC_WFF_ACCESS_KEY` and `PUBLIC_SITE_URL` under Settings, Environment Variables, then redeploy.
- **Netlify**: add the same variables under Site configuration, Environment variables. You don't need Netlify Forms.
- **Cloudflare Pages**: use `adapter-cloudflare`, or `adapter-static` with the `build` output directory, and set the variables for the build.

With `$env/static/public`, a changed variable needs a new build. After the first deploy, add the domain to allowed domains and send yourself a test message.

## Common Problems

- **Build error "PUBLIC_WFF_ACCESS_KEY is not exported".** The variable isn't set in `.env` or on the host. `$env/static/public` fails the build when a variable is missing.
- **CORS error.** The endpoint allows `POST` from any origin. Check the URL and remove any `credentials: "include"`.
- **`fetch` returns HTML.** The `Accept: application/json` header is missing.
- **The no-JavaScript post ends on the wrong thank-you page.** `PUBLIC_SITE_URL` doesn't match the live host.
- **`429 Too many requests`.** One IP sent more than 20 submissions in a minute (and is blocked for an hour if it keeps going), or the form got more than 120 in a minute. Over the Free plan's 500 submissions a month the `429` has a different message. See [pricing](/pricing).
- **Two emails for one message.** The button wasn't disabled while sending; the `sending` guard prevents it.

## FAQ

### Does A SvelteKit Contact Form Need A Server?

No. The form posts from the browser, so it works with `adapter-static` as well as server adapters.

### Does It Work In A Plain Svelte App?

Yes. Replace the `$env/static/public` import with `import.meta.env.VITE_WFF_ACCESS_KEY` and the rest stays the same.

### Can I Send JSON Instead Of FormData?

Yes. Send `Content-Type: application/json` with `access_key` in the object. Keep `botcheck` as an empty string (or `false`). Any other value is treated as a bot.

## Related

- [Astro contact form](/docs/frameworks/astro) and [HTML form to email](/docs/frameworks/plain-js).
- [Static site contact form](/docs/getting-started/static-site-contact-form).
- [FAQ and troubleshooting](/docs/help/faq).
