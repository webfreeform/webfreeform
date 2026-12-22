---
title: React Contact Form
description: Build a React contact form that emails you, with React 19 useActionState or React Hook Form, TypeScript types and real error handling. No server.
section: Framework guides
order: 2
navTitle: React
seoTitle: "React Contact Form With React Hook Form | WebfreeForm"
updated: 2026-12-13
---

This React contact form sends each message to your inbox and your WebfreeForm dashboard straight from the browser, so you don't write or host any server code. It works in any React setup, such as Vite, React Router or Gatsby. The page gives you two complete components: one built on React 19's `useActionState`, and one built on React Hook Form for when you want field-level validation.

Using Next.js? The [Next.js contact form guide](/docs/frameworks/nextjs) covers the App Router, `"use client"` and static export. Everything below still applies there.

## Before You Start

You need an access key. [Create a free account](https://app.webfreeform.com/login?signup=1), add a form in the dashboard and copy the key from its Setup tab. The key is a UUID that identifies the form.

Then add your own email address as a recipient on the form and confirm it. Notifications only go to addresses that have been verified, which stops anyone using your form to send mail to strangers.

## How A React Form Submit Works Here

The component posts the fields to `https://api.webfreeform.com/submit` with `fetch`. WebfreeForm checks the key, the honeypot, the allowed domains and any captcha, queues the submission and answers with JSON. Your component reads that JSON and shows a message. The email itself is sent a moment later. While the request is in flight the button is disabled, and the form ends in one of two states: sent or error.

<figure class="wff-figure"><img src="/images/docs/frameworks/react/react-contact-form-states-1600.webp" srcset="/images/docs/frameworks/react/react-contact-form-states-800.webp 800w, /images/docs/frameworks/react/react-contact-form-states-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="The four states of a React contact form: idle, sending with a disabled button, sent with a tick, and error." width="1600" height="900" loading="lazy" decoding="async"><figcaption>Idle, sending, then sent or error: every component on this page moves through these states.</figcaption></figure>

The API answers in JSON when the body is JSON, or when the request has an `Accept: application/json` header. Without that header a `FormData` post gets a `303` redirect, and `fetch` follows it and hands you an HTML page. That is the most common reason a React form "succeeds" but `res.json()` throws.

These are the two shapes you will get back:

```ts
// src/lib/webfreeform.ts
export type SubmitSuccess = {
  success: true;
  message: string; // "Form submitted successfully"
  data: Record<string, string>;
  body: { message: string; data: Record<string, string> };
};

export type SubmitFailure = {
  success: false;
  message: string; // written for visitors, safe to show as is
};

export type SubmitResponse = SubmitSuccess | SubmitFailure;

export const SUBMIT_URL = "https://api.webfreeform.com/submit";
export const ACCESS_KEY = import.meta.env.VITE_WFF_ACCESS_KEY ?? "YOUR_ACCESS_KEY";
```

The `body` copy exists so code written for the Web3Forms response shape keeps working. Checking `success` is enough. Every failure has a `message` meant for visitors, such as `Too many requests. Please wait a while and try again.`, so you can put it on the page without rewording it. The full list is in [JavaScript and AJAX responses](/docs/forms/javascript#error-responses).

## React 19 Contact Form With useActionState

React 19 lets a `<form>` take a function as its `action`. `useActionState` runs that function with the form's data and gives you the returned state plus an `isPending` flag. That covers the four states without any extra `useState` calls.

```tsx
// src/components/ContactForm.tsx
import { useActionState } from "react";
import { ACCESS_KEY, SUBMIT_URL, type SubmitResponse } from "../lib/webfreeform";

type FormState =
  | { status: "idle" }
  | { status: "sent" }
  | { status: "error"; message: string; values: Record<string, string> };

async function send(_prev: FormState, formData: FormData): Promise<FormState> {
  formData.set("access_key", ACCESS_KEY);
  const values = Object.fromEntries(
    ["name", "email", "message"].map((k) => [k, String(formData.get(k) ?? "")]),
  );

  try {
    const res = await fetch(SUBMIT_URL, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: formData,
    });
    const result = (await res.json()) as SubmitResponse;
    if (result.success) return { status: "sent" };
    return { status: "error", message: result.message, values };
  } catch {
    return { status: "error", message: "We couldn't reach the server. Please try again.", values };
  }
}

export default function ContactForm() {
  const [state, formAction, isPending] = useActionState(send, { status: "idle" });
  const old = state.status === "error" ? state.values : undefined;

  return (
    <form action={formAction}>
      <label htmlFor="cf-name">Name</label>
      <input id="cf-name" name="name" autoComplete="name" required defaultValue={old?.name} />

      <label htmlFor="cf-email">Email</label>
      <input id="cf-email" name="email" type="email" autoComplete="email" required defaultValue={old?.email} />

      <label htmlFor="cf-message">Message</label>
      <textarea id="cf-message" name="message" rows={5} required defaultValue={old?.message} />

      {/* Honeypot: hidden from people, filled in by simple bots */}
      <input type="checkbox" name="botcheck" style={{ display: "none" }} tabIndex={-1} autoComplete="off" />

      <button type="submit" disabled={isPending}>
        {isPending ? "Sending..." : "Send message"}
      </button>

      <p role="status" aria-live="polite">
        {state.status === "sent" && "Thanks! Your message has been sent."}
        {state.status === "error" && state.message}
      </p>
    </form>
  );
}
```

A few details matter here. React 19 resets uncontrolled fields once a form action finishes, and that includes an action that returns an error. Without the `values` round trip, a visitor who hits a rate limit would lose their message. Returning the values and passing them back as `defaultValue` puts them back in the boxes.

`isPending` stays `true` until the action resolves, so the disabled button stops double submits. The `required` and `type="email"` attributes still run, because the browser validates before it calls the action.

### The Same Form With useState On React 18

If you are still on React 18, use an `onSubmit` handler instead. Read `event.currentTarget` before the first `await`, because the event object may be reused afterwards.

```tsx
import { useState, type FormEvent } from "react";
import { ACCESS_KEY, SUBMIT_URL, type SubmitResponse } from "../lib/webfreeform";

type Status = "idle" | "sending" | "sent" | "error";

export default function ContactForm() {
  const [status, setStatus] = useState<Status>("idle");
  const [message, setMessage] = useState("");

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (status === "sending") return;
    setStatus("sending");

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
        setStatus("sent");
        form.reset();
      } else {
        setStatus("error");
        setMessage(result.message);
      }
    } catch {
      setStatus("error");
      setMessage("We couldn't reach the server. Please try again.");
    }
  }

  return (
    <form onSubmit={handleSubmit}>
      {/* same fields, honeypot and status paragraph as above */}
      <button type="submit" disabled={status === "sending"}>
        {status === "sending" ? "Sending..." : "Send message"}
      </button>
      <p role="status" aria-live="polite">
        {status === "sent" ? "Thanks! Your message has been sent." : status === "error" ? message : ""}
      </p>
    </form>
  );
}
```

## React Hook Form Example

React Hook Form is a good fit when you want messages under each field, custom rules, or a schema library later. It keeps inputs uncontrolled, so typing doesn't re-render the whole form. The example below sends JSON, shows errors per field and puts the API's message in a form-level error.

```tsx
// src/components/ContactFormRHF.tsx
import { useForm } from "react-hook-form";
import { ACCESS_KEY, SUBMIT_URL, type SubmitResponse } from "../lib/webfreeform";

type ContactValues = {
  name: string;
  email: string;
  message: string;
  botcheck: string; // honeypot, must stay ""
};

export default function ContactFormRHF() {
  const {
    register,
    handleSubmit,
    reset,
    setError,
    formState: { errors, isSubmitting, isSubmitSuccessful },
  } = useForm<ContactValues>({
    defaultValues: { name: "", email: "", message: "", botcheck: "" },
  });

  async function onSubmit(values: ContactValues) {
    try {
      const res = await fetch(SUBMIT_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ access_key: ACCESS_KEY, subject: "New message from the website", ...values }),
      });
      const result = (await res.json()) as SubmitResponse;
      if (!result.success) {
        setError("root.server", { type: String(res.status), message: result.message });
        return;
      }
      reset();
    } catch {
      setError("root.server", { type: "network", message: "We couldn't reach the server. Please try again." });
    }
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} noValidate>
      <label htmlFor="rhf-name">Name</label>
      <input
        id="rhf-name"
        autoComplete="name"
        aria-invalid={errors.name ? "true" : "false"}
        aria-describedby="rhf-name-error"
        {...register("name", { required: "Please tell us your name." })}
      />
      <p id="rhf-name-error">{errors.name?.message}</p>

      <label htmlFor="rhf-email">Email</label>
      <input
        id="rhf-email"
        type="email"
        autoComplete="email"
        aria-invalid={errors.email ? "true" : "false"}
        aria-describedby="rhf-email-error"
        {...register("email", {
          required: "We need an email address to reply to.",
          pattern: { value: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, message: "That email address doesn't look right." },
        })}
      />
      <p id="rhf-email-error">{errors.email?.message}</p>

      <label htmlFor="rhf-message">Message</label>
      <textarea
        id="rhf-message"
        rows={5}
        aria-invalid={errors.message ? "true" : "false"}
        aria-describedby="rhf-message-error"
        {...register("message", {
          required: "Please write a message.",
          maxLength: { value: 5000, message: "Please keep it under 5,000 characters." },
        })}
      />
      <p id="rhf-message-error">{errors.message?.message}</p>

      {/* Honeypot as a text input, so its value is "" and never false */}
      <input type="text" style={{ display: "none" }} tabIndex={-1} autoComplete="off" {...register("botcheck")} />

      <button type="submit" disabled={isSubmitting}>
        {isSubmitting ? "Sending..." : "Send message"}
      </button>

      <p role="status" aria-live="polite">
        {isSubmitSuccessful && !errors.root?.server ? "Thanks! Your message has been sent." : ""}
        {errors.root?.server?.message}
      </p>
    </form>
  );
}
```

Install it with `npm install react-hook-form`. `handleSubmit` runs your rules first and only calls `onSubmit` when they pass. While the promise is pending, `isSubmitting` is `true`, which disables the button.

<figure class="wff-figure"><img src="/images/docs/frameworks/react/react-hook-form-submit-flow-1600.webp" srcset="/images/docs/frameworks/react/react-hook-form-submit-flow-800.webp 800w, /images/docs/frameworks/react/react-hook-form-submit-flow-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="React Hook Form submit flow: register the fields, validate them, send JSON with fetch, and the message reaches the inbox." width="1600" height="900" loading="lazy" decoding="async"><figcaption>React Hook Form validates in the browser first, so only complete messages reach WebfreeForm.</figcaption></figure>

Errors under `root` don't belong to a field and don't block the next submit, so the visitor can fix the problem and try again. The `subject` key in the JSON sets the subject line of your notification email; it is one of the [hidden form fields WebfreeForm reads](/docs/forms/reserved-fields), and it never shows up as content.

### Why The Honeypot Is A Text Input Here

WebfreeForm treats a filled-in `botcheck` value as a bot. It answers with success and stores nothing. An empty value and the boolean `false` (what an unchecked checkbox registered with React Hook Form sends) both count as empty, so a hidden text input and a hidden checkbox both work.

## Where The Access Key Lives

The access key is public by design. It ends up in your JavaScript bundle and anyone can read it, which is fine because it can only send submissions to your form. It can't read submissions or change settings. If a key is abused you can pause the form, add allowed domains or create a new form.

With Vite, put it in `.env` as `VITE_WFF_ACCESS_KEY=...`. Only variables that start with `VITE_` reach browser code, and they are written into the bundle at build time. For TypeScript, declare the variable once:

```ts
// src/vite-env.d.ts
interface ImportMetaEnv {
  readonly VITE_WFF_ACCESS_KEY: string;
}
```

Other tools use other prefixes: `NEXT_PUBLIC_` in Next.js, `PUBLIC_` in SvelteKit and Astro, `NUXT_PUBLIC_` in Nuxt. Never put a secret such as a Turnstile secret key in any of them. That goes only into the WebfreeForm dashboard.

## Allowed Domains

Once the site is live, list its domain in the form's **Allowed domains** setting. Submissions from any other website then get `403`. `example.com` also covers `www.example.com`, and `*.example.com` covers every subdomain. `localhost` and `127.0.0.1` are always accepted, so your dev server keeps working. An empty list accepts every site.

## Spam Protection And Turnstile

The honeypot catches simple bots. For more, turn on Cloudflare Turnstile. In React, render the widget explicitly so it survives re-renders:

```tsx
import { useEffect, useRef } from "react";

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: { sitekey: string }) => string;
      reset: (id?: string) => void;
      remove: (id: string) => void;
    };
  }
}

export function Turnstile({ siteKey }: { siteKey: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ref.current || !window.turnstile) return;
    const id = window.turnstile.render(ref.current, { sitekey: siteKey });
    return () => window.turnstile?.remove(id);
  }, [siteKey]);
  return <div ref={ref} />;
}
```

Load `https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit` once in `index.html` and place `<Turnstile />` inside the `<form>`. The widget adds a hidden `cf-turnstile-response` input, so `FormData` picks the token up. With React Hook Form and JSON, read that input and add it to the body under the same name. A token works once, so call `window.turnstile.reset()` after each attempt. The [Cloudflare Turnstile setup guide](/docs/features/turnstile) covers the dashboard side, and [form spam protection](/docs/features/spam-protection) explains the other layers.

## Accessibility Checklist

- Every input has a `<label>` tied to it with `htmlFor` and `id`. Placeholders are not labels.
- The status paragraph has `role="status"` and `aria-live="polite"`, so screen readers read out the result without moving focus. Keep it in the DOM from the start; a live region added later is often not announced.
- Field errors are linked with `aria-describedby` and flagged with `aria-invalid`.
- The honeypot has `tabIndex={-1}` and `display: none`, so keyboard and screen reader users never reach it.
- Disable the button while sending, but don't hide it. People need to see that something is happening.

## Deploying

A React app built with Vite is a folder of static files, and the form talks to WebfreeForm directly, so any static host works.

- **Vercel**: add `VITE_WFF_ACCESS_KEY` under Project Settings, Environment Variables, then redeploy.
- **Netlify**: add it under Site configuration, Environment variables. Netlify Forms is a separate product; you don't need the `netlify` attribute on this form.
- **Cloudflare Pages**: add it under Settings, Variables and Secrets for the build.

Variables are read at build time, so a change needs a new build. Then add the live domain to allowed domains and send yourself a test message.

## Common Problems

- **The browser reports a CORS error.** The submit endpoint allows every origin for `POST`, so a real CORS failure usually means a typo in the URL or `credentials: "include"` on the request. Remove it; the API uses no cookies.
- **`res.json()` throws "Unexpected token <".** The `Accept: application/json` header is missing, so `fetch` followed the redirect to an HTML page.
- **It works on localhost but not live.** The live domain isn't in allowed domains, or the environment variable wasn't set on the host when it built. Check the network tab: a `403` names the problem.
- **`429 Too many requests`.** One IP sent more than 20 submissions in a minute (and is blocked for an hour if it keeps going), or the form got more than 120 in a minute. The Free plan also has 500 submissions a month; over that you get a `429` with a different message. Repeated testing from one machine is the usual cause.
- **The key is `undefined`.** The variable doesn't start with `VITE_`, or the dev server wasn't restarted after editing `.env`.
- **Two emails for one message.** The button wasn't disabled while sending. Use `isPending`, `isSubmitting` or a `sending` status as shown.
- **Success, but nothing in the inbox.** Check the dashboard's spam view, then the `botcheck` value as explained above.

## FAQ

### Do I Need A Backend For A React Contact Form?

No. The component posts to WebfreeForm from the browser, and WebfreeForm stores the message and emails it to your verified recipients.

### Can I Use Formik Or Zod Instead?

Yes. Any library works as long as the final request posts the fields plus `access_key` as JSON or `FormData`, with `Accept: application/json`.

### Is It Safe To Ship The Access Key In The Bundle?

Yes. It can only create submissions for that form. Use allowed domains and a captcha if someone abuses it.

### Does It Work With React Native?

The same `fetch` call works, but there is no browser `Origin` header, so a form with allowed domains rejects it unless you turn on **Allow server-side posts**.

## Related

- [Vue contact form](/docs/frameworks/vue) and [SvelteKit contact form](/docs/frameworks/svelte) for other frameworks.
- [JavaScript form submit with fetch](/docs/forms/javascript) for every response and status code.
- [FAQ and troubleshooting](/docs/help/faq).
