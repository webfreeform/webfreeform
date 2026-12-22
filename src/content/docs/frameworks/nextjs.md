---
title: Next.js Contact Form
description: A Next.js contact form for the App Router that works with static export. TypeScript client component, sending and error states, no API route.
section: Framework guides
order: 3
navTitle: Next.js
seoTitle: "Next.js Contact Form With Static Export | WebfreeForm"
updated: 2026-12-13
---

This Next.js contact form is a small client component that posts from the visitor's browser to WebfreeForm, which stores the message and emails it to you. It works with the App Router whether you deploy to a Node server, to Vercel, or as a fully static site built with `output: "export"`. You don't need an API route, a route handler or a server action.

The examples use TypeScript and the App Router. They also work in the Pages Router if you drop the `"use client"` line. For a plain React app without Next.js, see the [React contact form guide](/docs/frameworks/react), which also has a full React Hook Form example.

## What You Need

- A WebfreeForm access key. [Sign up for free](https://app.webfreeform.com/login?signup=1), create a form and copy the key from its Setup tab.
- A verified recipient on that form. Add your address in the form's email settings and click the confirmation link. Notifications only go to verified addresses.
- A Next.js app using the App Router.

## How A Next.js Form Submission Works Here

The form lives in a client component. When the visitor clicks Send, the component builds a `FormData` object, adds the access key and posts it to `https://api.webfreeform.com/submit` with an `Accept: application/json` header. WebfreeForm checks the key, the allowed domains, the honeypot and any captcha, queues the submission and answers with JSON. The component shows the result. The email follows a moment later.

Nothing runs on your server for this. That is why the same component works on a static export, where there is no server at all.

<figure class="wff-figure"><img src="/images/docs/frameworks/nextjs/nextjs-static-export-contact-form-flow-1600.webp" srcset="/images/docs/frameworks/nextjs/nextjs-static-export-contact-form-flow-800.webp 800w, /images/docs/frameworks/nextjs/nextjs-static-export-contact-form-flow-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Next.js static export contact form flow: next build writes out/, the browser posts the form to the endpoint, email arrives." width="1600" height="900" loading="lazy" decoding="async"><figcaption>With a static export there is no Next.js server in the path. The browser talks to the form endpoint directly.</figcaption></figure>

## Response Types

Put the types and constants in one file so every form on the site shares them:

```ts
// lib/webfreeform.ts
export type SubmitResponse =
  | {
      success: true;
      message: string; // "Form submitted successfully"
      data: Record<string, string>;
      body: { message: string; data: Record<string, string> };
    }
  | { success: false; message: string };

export const SUBMIT_URL = "https://api.webfreeform.com/submit";
export const ACCESS_KEY = process.env.NEXT_PUBLIC_WFF_ACCESS_KEY ?? "";
```

`body` repeats `message` and `data` for code written against the Web3Forms shape. You only need to check `success`. Every failure carries a `message` written for visitors, such as `This website is not allowed to use this form. Add it to the form's allowed domains.`, so you can show it as it is. All of them are listed in the [JavaScript and AJAX reference](/docs/forms/javascript#error-responses).

## The Next.js Contact Form Component

```tsx
// app/contact/contact-form.tsx
"use client";

import { useState, type FormEvent } from "react";
import { ACCESS_KEY, SUBMIT_URL, type SubmitResponse } from "@/lib/webfreeform";

type Status =
  | { state: "idle" }
  | { state: "sending" }
  | { state: "sent" }
  | { state: "error"; message: string };

export function ContactForm() {
  const [status, setStatus] = useState<Status>({ state: "idle" });
  const sending = status.state === "sending";

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending) return;
    const form = event.currentTarget; // read before any await
    setStatus({ state: "sending" });

    const formData = new FormData(form);
    formData.set("access_key", ACCESS_KEY);

    try {
      const res = await fetch(SUBMIT_URL, {
        method: "POST",
        headers: { Accept: "application/json" },
        body: formData,
      });
      const result = (await res.json()) as SubmitResponse;
      if (result.success) {
        setStatus({ state: "sent" });
        form.reset();
      } else {
        setStatus({ state: "error", message: result.message });
      }
    } catch {
      setStatus({ state: "error", message: "We couldn't reach the server. Please try again." });
    }
  }

  return (
    <form onSubmit={onSubmit}>
      <input type="hidden" name="subject" value="New message from example.com" />

      <label htmlFor="cf-name">Name</label>
      <input id="cf-name" name="name" autoComplete="name" required />

      <label htmlFor="cf-email">Email</label>
      <input id="cf-email" name="email" type="email" autoComplete="email" required />

      <label htmlFor="cf-message">Message</label>
      <textarea id="cf-message" name="message" rows={5} required />

      {/* Honeypot: people never see it, simple bots fill it in */}
      <input type="checkbox" name="botcheck" style={{ display: "none" }} tabIndex={-1} autoComplete="off" />

      <button type="submit" disabled={sending}>
        {sending ? "Sending..." : "Send message"}
      </button>

      <p role="status" aria-live="polite">
        {status.state === "sent" && "Thanks! Your message has been sent."}
        {status.state === "error" && status.message}
      </p>
    </form>
  );
}
```

Then render it from a page. The page itself stays a server component, so its heading and text are in the HTML and only the form ships JavaScript:

```tsx
// app/contact/page.tsx
import type { Metadata } from "next";
import { ContactForm } from "./contact-form";

export const metadata: Metadata = { title: "Contact us" };

export default function ContactPage() {
  return (
    <main>
      <h1>Contact us</h1>
      <ContactForm />
    </main>
  );
}
```

The `email` field becomes the Reply-To of your notification, so you can answer straight from your inbox. The hidden `subject` field sets the email's subject line and never appears as content. Both are explained in the [hidden form fields reference](/docs/forms/reserved-fields).

If you prefer React 19's form actions, `useActionState` works in a client component too, and it is still a plain browser function rather than a server action. The React guide has that version.

## Static Export With output: "export"

To build a static site, set the output mode:

```ts
// next.config.ts
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "export",
};

export default nextConfig;
```

`next build` then writes plain HTML, CSS and JavaScript to `out/`, which any static host can serve. Server actions, route handlers that read the request, and other server-only features are not available in a static export. That doesn't matter here: the form never needs your server, because it posts to WebfreeForm from the browser.

`NEXT_PUBLIC_` variables are replaced with their values when you run `next build`. On a static export there is no later moment to read them, so the variable has to be set in the build environment.

## Why Server Actions Aren't Needed

Many Next.js tutorials send email from a server action or a route handler with an SMTP library. With WebfreeForm that step is already done for you, and posting from your server has real downsides:

- All your visitors would share your server's IP address. The per-IP limit is 20 submissions a minute, and going over it repeatedly blocks that IP for an hour, so one busy afternoon could block your whole contact form.
- A server request carries no browser `Origin` header. A form with allowed domains rejects it with `403 This form only accepts submissions from its allowed websites.` unless you switch on **Allow server-side posts**.
- It doesn't work with `output: "export"` at all.

For server-to-server use, the [Submissions API](/docs/reference/submissions-api) can create submissions with a secret API key. For a form in a page, submit from the browser.

## Where The Access Key Lives

Put the key in `.env.local`:

```bash
NEXT_PUBLIC_WFF_ACCESS_KEY=YOUR_ACCESS_KEY
```

The `NEXT_PUBLIC_` prefix is what makes Next.js include the value in browser code. Without it, `process.env.NEXT_PUBLIC_WFF_ACCESS_KEY` is empty in the client component and you get `Missing access_key`.

Shipping the key to the browser is fine. It is public by design and can only send submissions to your form. It can't read your submissions or change settings. If someone abuses it, pause the form, add allowed domains or create a new form with a new key.

<figure class="wff-figure"><img src="/images/docs/frameworks/nextjs/nextjs-public-access-key-env-1600.webp" srcset="/images/docs/frameworks/nextjs/nextjs-public-access-key-env-800.webp 800w, /images/docs/frameworks/nextjs/nextjs-public-access-key-env-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Where the public access key lives in Next.js: a NEXT_PUBLIC_ variable in .env.local goes into the browser bundle." width="1600" height="900" loading="lazy" decoding="async"><figcaption>The key can only send to your form, so it is safe in the browser bundle.</figcaption></figure>

Keep real secrets out of `NEXT_PUBLIC_` variables. The Turnstile secret key, for example, belongs only in the WebfreeForm dashboard.

## Allowed Domains

After launch, add your domain in the form's **Allowed domains** setting. `example.com` covers `example.com` and `www.example.com`. `*.example.com` covers every subdomain too. `localhost` and `127.0.0.1` are always accepted, so `next dev` keeps working.

Preview deployments run on their own hostnames. Add a preview hostname to the list if you want to test the form there; otherwise those submissions get `403`.

## Adding Cloudflare Turnstile

The honeypot stops simple bots. For stronger [form spam protection](/docs/features/spam-protection), add Turnstile. Load the script with `next/script` and put the widget inside the form:

```tsx
// app/contact/turnstile.tsx
"use client";

import Script from "next/script";

export function Turnstile() {
  return (
    <>
      <div className="cf-turnstile" data-sitekey={process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY} />
      <Script src="https://challenges.cloudflare.com/turnstile/v0/api.js" strategy="afterInteractive" />
    </>
  );
}
```

Render `<Turnstile />` inside the `<form>`, just above the button.

The widget adds a hidden `cf-turnstile-response` input, and `new FormData(form)` sends it along. Tokens work once, so call `window.turnstile?.reset()` at the end of `onSubmit`. If the widget renders after a client-side navigation and doesn't appear, render it explicitly as shown in the React guide. Then choose Cloudflare Turnstile in the form's spam protection settings and paste your secret key. The [Turnstile guide](/docs/features/turnstile) walks through the Cloudflare side.

## Accessibility

- Each field has a visible `<label>` linked by `htmlFor` and `id`.
- The status paragraph has `role="status"` and `aria-live="polite"` and is always rendered, so screen readers announce the result when the text changes.
- The button is disabled while sending, which also prevents a double submit.
- The honeypot is hidden with `display: none` and `tabIndex={-1}`, so keyboard users never land on it.
- `autoComplete` values help people fill the form quickly on mobile.

## Deploying The Form

- **Vercel**: add `NEXT_PUBLIC_WFF_ACCESS_KEY` under Settings, Environment Variables, for Production and Preview, then redeploy. Vercel serves both server and static builds.
- **Netlify**: add the variable under Site configuration, Environment variables. You don't need Netlify Forms or its `netlify` attribute for this form.
- **Cloudflare Pages**: for `output: "export"`, set the build output directory to `out` and add the variable for the build.

After the first deploy, add the live domain to allowed domains and send a test message from the real site.

## Common Problems

- **CORS error in the console.** The submit endpoint accepts `POST` from any origin, so check the URL for typos and remove any `credentials: "include"` option. The API uses no cookies.
- **`Missing access_key` on the live site but not locally.** The variable is set in `.env.local` but not on the host, or it lacks the `NEXT_PUBLIC_` prefix. Set it and rebuild.
- **`res.json()` fails with an HTML response.** The `Accept: application/json` header is missing, so `fetch` followed the redirect to a thank-you page.
- **`403` after launch.** The live domain or the preview hostname isn't in allowed domains.
- **`429 Too many requests`.** One IP sent over 20 submissions in a minute (and is blocked for an hour if it keeps going), or the form got over 120 in a minute. The Free plan's 500 submissions a month gives a `429` with its own message. Heavy testing from one network is the usual cause.
- **Duplicate emails.** The button wasn't disabled while sending, or the handler ran twice. The `if (sending) return` line guards against both.
- **Hydration warnings.** Usually a browser extension that fills form fields before React loads. They don't affect sending.

## FAQ

### Does This Next.js Contact Form Need An API Route?

No. The browser posts directly to WebfreeForm, which works the same on a Node server and on a static export.

### Can I Use It With The Pages Router?

Yes. Remove `"use client"` and import the component into any page.

### Does It Work Without JavaScript?

A client component needs JavaScript to submit with `fetch`. For a no-JavaScript fallback, give the `<form>` `action="https://api.webfreeform.com/submit"` and `method="POST"`, a hidden `access_key` input and a hidden `redirect` to a page on your own domain. See [redirect after form submit](/docs/forms/redirects).

### How Many Submissions Can I Receive?

The Free plan includes 500 submissions a month across all your forms. See [pricing](/pricing).

## Related

- [Static site contact form](/docs/getting-started/static-site-contact-form) for other hosts and generators.
- [Cloudflare Turnstile for forms](/docs/features/turnstile).
- [FAQ and troubleshooting](/docs/help/faq).
- Other guides: [React](/docs/frameworks/react), [Astro](/docs/frameworks/astro).
