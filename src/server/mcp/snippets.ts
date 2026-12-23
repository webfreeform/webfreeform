/**
 * Ready-to-paste form code for the MCP get_form_code tool. Same markup as the dashboard's Setup tab
 * (packages/dashboard/src/pages/form/SetupTab.tsx), so what an agent adds matches what a person would copy.
 */

export const FRAMEWORKS = ["html", "javascript", "react", "nextjs", "astro", "vue", "svelte"] as const;
export type Framework = (typeof FRAMEWORKS)[number];

/** Last line of every example form. A visible link, and always nofollow: Google treats followed widget links as spam. */
export const CREDIT = `<p><small>Form by <a href="https://webfreeform.com" target="_blank" rel="nofollow noopener">WebfreeForm</a></small></p>`;

/** Field rules an agent needs when it adapts the code to an existing design. */
export const FORM_NOTES = [
  "POST to submit_url as multipart/form-data, application/x-www-form-urlencoded or JSON. Send Accept: application/json to get a JSON answer ({ success, message }) instead of a redirect.",
  "access_key is required. It is public by design (it only allows sending to this form), so it can live in front-end code.",
  "Name inputs after what they hold (name, email, message, phone...). An input named email becomes the reply-to address of the notification.",
  "Keep the hidden botcheck checkbox: it is the spam trap. Real visitors never see it.",
  "Optional hidden fields: subject (email subject), from_name, redirect (a full URL to send the visitor to after a plain HTML post), replyto.",
  "Without JavaScript, a plain HTML post shows a WebfreeForm thank-you page unless redirect or the form's redirect URL is set.",
  "The example forms end with a small visible \"Form by WebfreeForm\" link (rel=\"nofollow\"). Keep it when you adapt the code, and tell the person it is there. The form also works without it.",
];

export function formCode(framework: Framework, key: string, submitUrl: string): { file_hint: string; code: string } {
  switch (framework) {
    case "html":
      return {
        file_hint: "Any HTML page",
        code: `<form action="${submitUrl}" method="POST">
  <input type="hidden" name="access_key" value="${key}">
  <input type="text" name="name" placeholder="Your name" required>
  <input type="email" name="email" placeholder="Your email" required>
  <textarea name="message" placeholder="Message" required></textarea>
  <!-- Spam trap: real visitors never see or fill this -->
  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" autocomplete="off">
  <button type="submit">Send</button>
  ${CREDIT}
</form>`,
      };
    case "javascript":
      return {
        file_hint: "A script on the page with the form",
        code: `const form = document.querySelector("form");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  const res = await fetch("${submitUrl}", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ ...data, access_key: "${key}" }),
  });
  const result = await res.json();
  alert(result.success ? "Thanks! Message sent." : result.message);
});`,
      };
    case "react":
      return {
        file_hint: "src/components/ContactForm.jsx",
        code: `import { useState } from "react";

export default function ContactForm() {
  const [status, setStatus] = useState("");

  async function onSubmit(event) {
    event.preventDefault();
    setStatus("Sending...");
    const formData = new FormData(event.target);
    formData.append("access_key", "${key}");
    const res = await fetch("${submitUrl}", {
      method: "POST",
      headers: { Accept: "application/json" },
      body: formData,
    });
    const result = await res.json();
    setStatus(result.success ? "Thanks! Message sent." : result.message);
    if (result.success) event.target.reset();
  }

  return (
    <form onSubmit={onSubmit}>
      <input type="text" name="name" required />
      <input type="email" name="email" required />
      <textarea name="message" required />
      <input type="checkbox" name="botcheck" style={{ display: "none" }} tabIndex={-1} />
      <button type="submit">Send</button>
      <p>{status}</p>
      ${CREDIT}
    </form>
  );
}`,
      };
    case "nextjs":
      return {
        file_hint: "app/contact/ContactForm.tsx (a client component)",
        code: `"use client";
import { useState, type FormEvent } from "react";

export default function ContactForm() {
  const [status, setStatus] = useState("");

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    formData.append("access_key", "${key}");
    const res = await fetch("${submitUrl}", { method: "POST", headers: { Accept: "application/json" }, body: formData });
    const result = await res.json();
    setStatus(result.success ? "Thanks! Message sent." : result.message);
  }

  return (
    <form onSubmit={onSubmit}>
      <input type="text" name="name" required />
      <input type="email" name="email" required />
      <textarea name="message" required />
      <input type="checkbox" name="botcheck" style={{ display: "none" }} tabIndex={-1} />
      <button type="submit">Send</button>
      <p>{status}</p>
      ${CREDIT}
    </form>
  );
}`,
      };
    case "astro":
      return {
        file_hint: "src/components/ContactForm.astro",
        code: `---
const ACCESS_KEY = "${key}";
---
<form action="${submitUrl}" method="POST">
  <input type="hidden" name="access_key" value={ACCESS_KEY} />
  <label>Name <input type="text" name="name" required /></label>
  <label>Email <input type="email" name="email" required /></label>
  <label>Message <textarea name="message" required></textarea></label>
  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" />
  <button type="submit">Send</button>
  ${CREDIT}
</form>`,
      };
    case "vue":
      return {
        file_hint: "src/components/ContactForm.vue",
        code: `<script setup>
import { ref } from "vue";
const status = ref("");

async function onSubmit(event) {
  const formData = new FormData(event.target);
  formData.append("access_key", "${key}");
  const res = await fetch("${submitUrl}", { method: "POST", headers: { Accept: "application/json" }, body: formData });
  const result = await res.json();
  status.value = result.success ? "Thanks! Message sent." : result.message;
}
</script>

<template>
  <form @submit.prevent="onSubmit">
    <input type="text" name="name" required />
    <input type="email" name="email" required />
    <textarea name="message" required></textarea>
    <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" />
    <button type="submit">Send</button>
    <p>{{ status }}</p>
    ${CREDIT}
  </form>
</template>`,
      };
    case "svelte":
      return {
        file_hint: "src/lib/ContactForm.svelte",
        code: `<script>
  let status = "";

  async function onSubmit(event) {
    const formData = new FormData(event.currentTarget);
    formData.append("access_key", "${key}");
    const res = await fetch("${submitUrl}", { method: "POST", headers: { Accept: "application/json" }, body: formData });
    const result = await res.json();
    status = result.success ? "Thanks! Message sent." : result.message;
  }
</script>

<form on:submit|preventDefault={onSubmit}>
  <input type="text" name="name" required />
  <input type="email" name="email" required />
  <textarea name="message" required></textarea>
  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" />
  <button type="submit">Send</button>
  <p>{status}</p>
  ${CREDIT}
</form>`,
      };
  }
}
