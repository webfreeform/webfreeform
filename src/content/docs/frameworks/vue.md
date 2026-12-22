---
title: Vue Contact Form
description: A Vue 3 contact form with script setup and TypeScript. Handle the Vue form submit with fetch, show sending, success and error states. No server.
section: Framework guides
order: 5
navTitle: Vue
seoTitle: "Vue Contact Form With Vue 3 Script Setup | WebfreeForm"
updated: 2026-12-13
---

This Vue contact form is a single-file component that sends each message to your inbox and your WebfreeForm dashboard, with no server code. It uses Vue 3, the Composition API with `<script setup>`, and TypeScript, and it works in any Vue app built with Vite. If you use Nuxt, the [Nuxt contact form guide](/docs/frameworks/nuxt) shows how to keep the key in runtime config instead.

## Before You Start

[Create a free WebfreeForm account](https://app.webfreeform.com/login?signup=1), add a form and copy its access key from the Setup tab. Then add your email address as a recipient on the form and confirm it. WebfreeForm only sends notifications to addresses that have been verified.

## How A Vue Form Submit Works Here

The component keeps the field values in a reactive object bound with `v-model`. On submit, `@submit.prevent` stops the browser's normal post, and the handler sends the values as JSON to `https://api.webfreeform.com/submit` with `fetch`. WebfreeForm checks the access key, the allowed domains, the honeypot and any captcha, queues the submission and replies with JSON. The component turns that reply into a message on the page. The email itself is sent a moment later.

Because the body is JSON, the API always answers with JSON. If you post `FormData` instead, add an `Accept: application/json` header, or you'll get a redirect to an HTML page.

<figure class="wff-figure"><img src="/images/docs/frameworks/vue/vue-contact-form-submit-flow-1600.webp" srcset="/images/docs/frameworks/vue/vue-contact-form-submit-flow-800.webp 800w, /images/docs/frameworks/vue/vue-contact-form-submit-flow-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Vue form submit flow: v-model state, @submit.prevent, a fetch request, then a success or error status message." width="1600" height="900" loading="lazy" decoding="async"><figcaption>The component owns the values and the status; WebfreeForm does the storing and emailing.</figcaption></figure>

## Response Types

Two shapes come back. Keep them in a small module so other forms can reuse them:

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

export const SUBMIT_URL = "https://api.webfreeform.com/submit";
export const ACCESS_KEY: string = import.meta.env.VITE_WFF_ACCESS_KEY ?? "";
```

The `body` copy matches the Web3Forms shape for older code; checking `success` is enough. Every failure has a `message` written for visitors, for example `Too many requests. Please wait a while and try again.`, so you can show it as it is. The full list is in the [JavaScript and AJAX reference](/docs/forms/javascript#error-responses).

## The Vue Contact Form Component

```vue
<!-- src/components/ContactForm.vue -->
<script setup lang="ts">
import { reactive, ref } from "vue";
import { ACCESS_KEY, SUBMIT_URL, type SubmitResponse } from "../lib/webfreeform";

type Status = "idle" | "sending" | "sent" | "error";

const empty = () => ({ name: "", email: "", message: "", botcheck: "" });
const fields = reactive(empty());
const status = ref<Status>("idle");
const errorMessage = ref("");

async function submit() {
  if (status.value === "sending") return;
  status.value = "sending";
  errorMessage.value = "";

  try {
    const res = await fetch(SUBMIT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        access_key: ACCESS_KEY,
        subject: "New message from the website",
        ...fields,
      }),
    });
    const result = (await res.json()) as SubmitResponse;
    if (result.success) {
      status.value = "sent";
      Object.assign(fields, empty());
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
  <form @submit.prevent="submit">
    <label for="cf-name">Name</label>
    <input id="cf-name" v-model.trim="fields.name" name="name" autocomplete="name" required />

    <label for="cf-email">Email</label>
    <input id="cf-email" v-model.trim="fields.email" type="email" name="email" autocomplete="email" required />

    <label for="cf-message">Message</label>
    <textarea id="cf-message" v-model="fields.message" name="message" rows="5" required />

    <!-- Honeypot: a text input so the value stays "" for people -->
    <input v-model="fields.botcheck" type="text" name="botcheck" style="display: none" tabindex="-1" autocomplete="off" />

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

Use it like any other component, for example in `App.vue` or a route view:

```vue
<script setup lang="ts">
import ContactForm from "./components/ContactForm.vue";
</script>

<template>
  <main>
    <h1>Contact us</h1>
    <ContactForm />
  </main>
</template>
```

A few notes on the code:

- `@submit.prevent` only runs after the browser's own checks pass, so `required` and `type="email"` still work with no extra code.
- The `email` field becomes the Reply-To of your notification, so you can reply from your inbox. The `subject` key sets the email's subject line and is not shown as content. Both are described in the [hidden form fields reference](/docs/forms/reserved-fields).
- `Object.assign(fields, empty())` clears the form only after a success. On an error the visitor keeps what they typed.
- If you add checkboxes bound to an array with `v-model`, the array is sent as JSON and arrives joined with commas, for example `Sales, Support`.

### Why The Honeypot Is A Text Input

WebfreeForm treats a filled-in `botcheck` as a bot. It answers with success and keeps nothing. An empty value and the boolean `false` (what an unchecked checkbox bound with `v-model` sends) both count as empty, so either a hidden text input or a hidden checkbox works.

## Sending FormData Instead

If you'd rather not keep the values in state, read them from the form element. This is useful for long forms or when you add a Turnstile widget:

```ts
async function submit(event: Event) {
  const form = event.currentTarget as HTMLFormElement;
  const formData = new FormData(form);
  formData.set("access_key", ACCESS_KEY);

  const res = await fetch(SUBMIT_URL, {
    method: "POST",
    headers: { Accept: "application/json" }, // without it you get a redirect, not JSON
    body: formData,
  });
  const result = (await res.json()) as SubmitResponse;
  // same status handling as above
}
```

Don't set `Content-Type` yourself for `FormData`; the browser adds it with the right boundary. With `FormData`, an unticked checkbox isn't sent at all, so a checkbox honeypot is fine here.

## Adding More Fields

Any field you add to `fields` and bind with `v-model` is stored and emailed under its own name, so `phone` or `company` need no setup in the dashboard. Use names a person will understand in the email, because they become the row labels. Up to 100 distinct field names are accepted, and each value is cut at 10,000 characters. Avoid the reserved names, such as `redirect` or `replyto`, unless you want their special meaning.

## Where The Access Key Lives

In a Vite project, put the key in `.env`:

```bash
VITE_WFF_ACCESS_KEY=YOUR_ACCESS_KEY
```

Only variables starting with `VITE_` reach browser code, and Vite writes their values into the bundle at build time. Add the type once so TypeScript knows about it:

```ts
// src/env.d.ts
interface ImportMetaEnv {
  readonly VITE_WFF_ACCESS_KEY: string;
}
```

The key being in the bundle is expected. It is public by design and can only send submissions to your form. It can't read submissions or change settings. If someone abuses it, pause the form, add allowed domains or create a new form. Real secrets, like your Turnstile secret key, never go in a `VITE_` variable; that one belongs in the WebfreeForm dashboard.

## Allowed Domains

When the site is live, list its domain in the form's **Allowed domains** setting so other websites get `403`. `example.com` also accepts `www.example.com`, and `*.example.com` accepts every subdomain. `localhost` and `127.0.0.1` are always allowed, so `npm run dev` keeps working.

## Spam Protection With Turnstile

The honeypot catches simple bots. To add Cloudflare Turnstile, load its script with `?render=explicit` in `index.html` and render the widget when the component mounts:

```ts
import { onBeforeUnmount, onMounted, ref } from "vue";

const turnstileEl = ref<HTMLDivElement | null>(null);
let widgetId: string | undefined;

onMounted(() => {
  const ts = (window as any).turnstile;
  if (turnstileEl.value && ts) {
    widgetId = ts.render(turnstileEl.value, { sitekey: import.meta.env.VITE_TURNSTILE_SITE_KEY });
  }
});
onBeforeUnmount(() => widgetId && (window as any).turnstile?.remove(widgetId));
```

Put `<div ref="turnstileEl" />` inside the form. The widget adds a hidden `cf-turnstile-response` input. With the `FormData` version it is sent automatically; with JSON, copy its value into the body under the same name. A token works once, so call `turnstile.reset(widgetId)` after every attempt. Then turn Turnstile on in the form's spam protection settings. See [Cloudflare Turnstile setup](/docs/features/turnstile) and [form spam protection](/docs/features/spam-protection).

## Accessibility

- Each input has a `<label>` with a matching `for` and `id`.
- The status paragraph is always in the DOM with `role="status"` and `aria-live="polite"`, so screen readers read the result when it changes.
- The button is disabled while sending and its text changes, so everyone can see the form is working.
- The honeypot is hidden with `display: none` and `tabindex="-1"`, out of reach of keyboard and screen reader users.

## Deploying

`npm run build` produces static files in `dist/`, and the form talks to WebfreeForm from the browser, so any static host works.

- **Vercel**: add `VITE_WFF_ACCESS_KEY` under Settings, Environment Variables, then redeploy.
- **Netlify**: add it under Site configuration, Environment variables. Netlify Forms isn't involved.
- **Cloudflare Pages**: add it as a build variable and set the output directory to `dist`.

Changing a variable needs a new build. After the first deploy, add the domain to allowed domains and send a test message.

## Common Problems

- **CORS error.** The endpoint accepts `POST` from any origin. Check the URL and remove `credentials: "include"` if you added it; the API uses no cookies.
- **`Missing access_key`.** `import.meta.env.VITE_WFF_ACCESS_KEY` is empty: the prefix is wrong, the dev server wasn't restarted after editing `.env`, or the host has no variable for the build.
- **Works locally, `403` live.** The live domain isn't in allowed domains yet.
- **`429 Too many requests`.** One IP sent more than 20 submissions in a minute (and is blocked for an hour if it keeps going), or the form got more than 120 in a minute. The Free plan's 500 submissions a month gives a `429` with a different message.
- **Two emails per message.** The button wasn't disabled. The `status === "sending"` guard prevents it.
- **Success, but nothing arrives.** Check the honeypot value, then the spam view in your dashboard.

## FAQ

### Does A Vue Contact Form Need A Backend?

No. The component posts to WebfreeForm from the browser, and WebfreeForm stores the message and emails your verified recipients.

### Does It Work With Vue 2?

The `fetch` logic is the same. Move the state into `data()` and the handler into `methods`.

### Can I Use VeeValidate Or Another Library?

Yes. Validate however you like, then send the values plus `access_key` as JSON.

## Related

- [Nuxt contact form](/docs/frameworks/nuxt) for Nuxt 3 and 4.
- [React contact form](/docs/frameworks/react) for the same form in React.
- [JavaScript form submit with fetch](/docs/forms/javascript) for every response.
- [FAQ and troubleshooting](/docs/help/faq).
