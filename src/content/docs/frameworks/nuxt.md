---
title: Nuxt Contact Form
description: A Nuxt contact form for Nuxt 3 and 4 with runtimeConfig.public, TypeScript and inline status messages. Works with nuxi generate. No server route.
section: Framework guides
order: 7
navTitle: Nuxt
seoTitle: "Nuxt Contact Form For Nuxt 3 And 4 | WebfreeForm"
updated: 2026-12-13
---

This Nuxt contact form is a single component that posts from the visitor's browser to WebfreeForm, which stores each message in your dashboard and emails it to your verified recipients. It works on Nuxt 3 and Nuxt 4, with server rendering or with a static site from `nuxi generate`, and it needs no Nitro server route. The form also keeps working before JavaScript loads, because it is a real HTML form with an `action`.

For a plain Vue app without Nuxt, use the [Vue contact form guide](/docs/frameworks/vue).

## Before You Start

[Sign up for free](https://app.webfreeform.com/login?signup=1), create a form and copy its access key from the Setup tab. Add your email address as a recipient on the form and click the confirmation link, because notifications only go to verified addresses.

## How The Nuxt Form Works

Nuxt renders the form to HTML on the server or at generate time, with `action="https://api.webfreeform.com/submit"` and `method="POST"`. After hydration, `@submit.prevent` takes over: the handler posts the form's `FormData` with `fetch` and an `Accept: application/json` header, and shows the reply on the page. If JavaScript hasn't loaded yet, the browser posts the form normally and WebfreeForm redirects the visitor to your thank-you page.

Either way the request comes from the visitor's browser. WebfreeForm checks the key, the allowed domains, the honeypot and any captcha, queues the submission and sends the email a moment later.

## Store The Key In runtimeConfig.public

Declare the key and your site's address in `nuxt.config.ts`:

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  runtimeConfig: {
    public: {
      wffAccessKey: "",
      siteUrl: "https://example.com",
    },
  },
});
```

Then set the value in `.env`:

```bash
NUXT_PUBLIC_WFF_ACCESS_KEY=YOUR_ACCESS_KEY
NUXT_PUBLIC_SITE_URL=https://example.com
```

Nuxt maps `NUXT_PUBLIC_WFF_ACCESS_KEY` to `runtimeConfig.public.wffAccessKey` by turning the rest of the name into camelCase. Only keys under `public` reach the browser, which is what you want for this key.

<figure class="wff-figure"><img src="/images/docs/frameworks/nuxt/nuxt-runtime-config-public-key-1600.webp" srcset="/images/docs/frameworks/nuxt/nuxt-runtime-config-public-key-800.webp 800w, /images/docs/frameworks/nuxt/nuxt-runtime-config-public-key-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Nuxt public access key path: from .env into runtimeConfig.public, into the browser form, then to the form endpoint." width="1600" height="900" loading="lazy" decoding="async"><figcaption>The key travels from your environment into public runtime config and ends up in the form the browser sends.</figcaption></figure>

The key is public by design. It can only send submissions to your form; it can't read them or change settings. If it is abused, pause the form, add allowed domains or create a new form. Keep real secrets, such as a Turnstile secret key, out of `runtimeConfig.public`. The Turnstile secret belongs in the WebfreeForm dashboard only.

### Static Generation And Environment Variables

On a server-rendered deployment, Nuxt reads `NUXT_PUBLIC_*` variables when the server starts, so you can change them without a rebuild. With `nuxi generate` there is no server: public values are written into the generated pages when you build. Set the variables in the build environment, and rebuild after changing them.

## Response Types

```ts
// utils/webfreeform.ts (auto-imported by Nuxt)
export type SubmitResponse =
  | {
      success: true;
      message: string; // "Form submitted successfully"
      data: Record<string, string>;
      body: { message: string; data: Record<string, string> };
    }
  | { success: false; message: string };
```

`body` repeats the content in the Web3Forms shape for compatibility; checking `success` is enough. Each failure has a `message` written for visitors, for example `This website is not allowed to use this form. Add it to the form's allowed domains.`. The full list is in the [JavaScript and AJAX reference](/docs/forms/javascript#error-responses).

## The Nuxt Contact Form Component

Create `components/ContactForm.vue`, or `app/components/ContactForm.vue` on the Nuxt 4 directory layout:

```vue
<script setup lang="ts">
const config = useRuntimeConfig();
type Status = "idle" | "sending" | "sent" | "error";

const status = ref<Status>("idle");
const errorMessage = ref("");
const thanksUrl = `${config.public.siteUrl}/thanks`;

async function onSubmit(event: Event) {
  if (status.value === "sending") return;
  const form = event.currentTarget as HTMLFormElement;
  status.value = "sending";

  try {
    const res = await fetch(form.action, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: new FormData(form),
    });
    const result = (await res.json()) as SubmitResponse;
    if (result.success) {
      status.value = "sent";
      form.reset();
    } else {
      status.value = "error";
      errorMessage.value = result.message;
    }
  } catch {
    status.value = "error";
    errorMessage.value = "We couldn't reach the server. Please try again.";
  }
}
</script>

<template>
  <form action="https://api.webfreeform.com/submit" method="POST" @submit.prevent="onSubmit">
    <input type="hidden" name="access_key" :value="config.public.wffAccessKey" />
    <input type="hidden" name="redirect" :value="thanksUrl" />
    <input type="hidden" name="subject" value="New message from the website" />

    <label for="cf-name">Name</label>
    <input id="cf-name" name="name" autocomplete="name" required />

    <label for="cf-email">Email</label>
    <input id="cf-email" type="email" name="email" autocomplete="email" required />

    <label for="cf-message">Message</label>
    <textarea id="cf-message" name="message" rows="5" required />

    <!-- Honeypot: hidden from people, filled in by simple bots -->
    <input type="checkbox" name="botcheck" style="display: none" tabindex="-1" autocomplete="off" />

    <button type="submit" :disabled="status === 'sending'">
      {{ status === "sending" ? "Sending..." : "Send message" }}
    </button>

    <p role="status" aria-live="polite">
      <template v-if="status === 'sent'">Thanks! Your message has been sent.</template>
      <template v-else-if="status === 'error'">{{ errorMessage }}</template>
    </p>
  </form>
</template>
```

Use it in a page such as `pages/contact.vue`:

```vue
<template>
  <main>
    <h1>Contact us</h1>
    <ContactForm />
  </main>
</template>
```

Nuxt auto-imports `ref`, `useRuntimeConfig`, the component and the `SubmitResponse` type from `utils/`, so there are no import lines.

The `email` field becomes the Reply-To of your notification email, and the hidden `subject` sets its subject line without showing up as content. The [hidden form fields reference](/docs/forms/reserved-fields) lists the others.

### Why fetch And Not $fetch

Nuxt's `$fetch` throws on any 4xx reply, so the visitor-friendly `message` ends up inside the error object, under `error.data.message`. The browser's `fetch` resolves for every status and gives you the JSON directly, which keeps the code short. If you prefer `$fetch`, wrap it in `try` and read `error.data` in the `catch`.

## Without JavaScript

Because the form has a real `action` and `method`, a visitor whose JavaScript hasn't loaded still sends the message. In that case WebfreeForm answers with a `303` redirect to the `redirect` field. Create `pages/thanks.vue` as that landing page.

WebfreeForm follows `redirect` only when it is an absolute `http` or `https` URL on the same host as the page that sent the form. That is why `siteUrl` must match your live domain exactly, including `www.` if you use it. Otherwise WebfreeForm uses the redirect saved in the form's settings, and then its own thank-you page. See [redirect after form submit](/docs/forms/redirects).

## Why Not A Nitro Server Route?

You could post from `server/api/contact.post.ts`, but WebfreeForm expects submissions from the visitor's browser:

- Server requests carry no `Origin` header, so a form with allowed domains rejects them with `403` unless you turn on **Allow server-side posts**.
- Every visitor would share your server's IP address. The per-IP limit is 20 submissions a minute, and going over it repeatedly blocks that IP for an hour.
- A site built with `nuxi generate` has no server to run the route.

For server-to-server use, the [Submissions API](/docs/reference/submissions-api) can create submissions with a secret API key.

## Allowed Domains

Once live, add your domain in the form's **Allowed domains** setting. `example.com` also covers `www.example.com`; `*.example.com` covers every subdomain. `localhost` and `127.0.0.1` are always accepted, so `nuxi dev` keeps working.

## Spam Protection With Turnstile

The honeypot stops simple bots. To add Cloudflare Turnstile, load its script with `useHead` in the component and place the widget inside the form:

```vue
<script setup lang="ts">
useHead({
  script: [{ src: "https://challenges.cloudflare.com/turnstile/v0/api.js", async: true, defer: true }],
});
</script>

<template>
  <!-- inside the <form>, above the button -->
  <div class="cf-turnstile" :data-sitekey="config.public.turnstileSiteKey" />
</template>
```

Add `turnstileSiteKey` to `runtimeConfig.public` next to the access key; the site key is public too. The widget adds a hidden `cf-turnstile-response` input, and `new FormData(form)` includes it. Tokens work once, so call `window.turnstile?.reset()` after each attempt. If the widget doesn't appear after a client-side navigation, render it with `turnstile.render()` in `onMounted`. Then choose Cloudflare Turnstile in the form's spam protection settings and paste your secret key. See [Cloudflare Turnstile setup](/docs/features/turnstile) and [form spam protection](/docs/features/spam-protection).

## Accessibility

- Every input has a `<label>` with matching `for` and `id`.
- The status paragraph is server-rendered with `role="status"` and `aria-live="polite"`, so screen readers announce the result when its text changes.
- The button is disabled while sending, which also stops double submits.
- The honeypot uses `display: none` and `tabindex="-1"`, so keyboard and screen reader users never reach it.

## Deploying

- **Vercel**: add `NUXT_PUBLIC_WFF_ACCESS_KEY` and `NUXT_PUBLIC_SITE_URL` under Settings, Environment Variables. Nuxt detects Vercel and builds for it.
- **Netlify**: add the same variables under Site configuration, Environment variables. You don't need Netlify Forms.
- **Cloudflare Pages**: for a static site, use `nuxi generate` and the `.output/public` directory, and set the variables for the build.

Then add the live domain to allowed domains and send yourself a test message.

## Common Problems

- **The access key is empty in the generated site.** `NUXT_PUBLIC_WFF_ACCESS_KEY` wasn't set when `nuxi generate` ran, or the key in `nuxt.config.ts` isn't under `public`.
- **CORS error.** The endpoint allows `POST` from any origin, so check the URL and drop any `credentials: "include"`.
- **`fetch` returns HTML.** The `Accept: application/json` header is missing.
- **The redirect is ignored.** `siteUrl` doesn't match the live host.
- **`429 Too many requests`.** One IP sent more than 20 submissions in a minute (and is blocked for an hour if it keeps going), or the form got more than 120 in a minute. Over the Free plan's 500 submissions a month you get a `429` with its own message. See [pricing](/pricing).
- **Two emails for one message.** The button wasn't disabled while sending; the `status` guard above prevents it.

Every error message is listed in [FAQ and troubleshooting](/docs/help/faq).

## FAQ

### Does A Nuxt Contact Form Need A Server?

No. The form posts from the browser, so it works on a static site from `nuxi generate` as well as with server rendering.

### Nuxt 3 Or Nuxt 4?

Both. The only difference is the folder: `components/` on the Nuxt 3 layout, `app/components/` on Nuxt 4.

### Can I Use useFetch?

`useFetch` is meant for loading data during rendering. For a submit button, `fetch` or `$fetch` in an event handler is the better fit.

## Related

- [Vue contact form](/docs/frameworks/vue), for Vue apps without Nuxt.
- [Static site contact form](/docs/getting-started/static-site-contact-form).
- [Contact form emails going to spam](/docs/help/emails-in-spam).
