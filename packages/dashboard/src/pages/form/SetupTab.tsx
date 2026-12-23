import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, BookOpen, CheckCircle2, Code2, Inbox, KeyRound, LifeBuoy, ListChecks, Plug, Send, Settings2, XCircle } from "lucide-react";
import { Link, useNavigate } from "react-router";
import { toast } from "sonner";
import { CodeBlock } from "../../components/app/CodeBlock";
import { CopyButton } from "../../components/app/CopyButton";
import { RowTile } from "../../components/app/List";
import { FormSites } from "../../components/app/FormSites";
import { SectionPanel } from "../../components/app/SectionPanel";
import { ComingSoon } from "../../components/app/Status";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../components/ui/tabs";
import type { FormDetail } from "../../lib/api";
import { qk } from "../../lib/queries";
import { cn } from "../../lib/utils";
import { DOCS, siteUrl } from "../../lib/site";
import { useFormOutlet } from "./FormLayout";

/** Public submit endpoint. In dev the Vite server proxies /submit to the Worker. */
export const SUBMIT_URL = import.meta.env.DEV ? `${window.location.origin}/submit` : "https://api.webfreeform.com/submit";

/** Last line of every example form. A visible link, and always nofollow: Google treats followed widget links as spam. Same line in src/server/mcp/snippets.ts. */
const CREDIT = `<p><small>Form by <a href="https://webfreeform.com" target="_blank" rel="nofollow noopener">WebfreeForm</a></small></p>`;

function snippets(key: string) {
  const html = `<form action="${SUBMIT_URL}" method="POST">
  <input type="hidden" name="access_key" value="${key}">
  <input type="text" name="name" placeholder="Your name" required>
  <input type="email" name="email" placeholder="Your email" required>
  <textarea name="message" placeholder="Message" required></textarea>
  <!-- Spam trap: real visitors never see or fill this -->
  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" autocomplete="off">
  <button type="submit">Send</button>
  ${CREDIT}
</form>`;
  const js = `const form = document.querySelector("form");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  const res = await fetch("${SUBMIT_URL}", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ ...data, access_key: "${key}" }),
  });
  const result = await res.json();
  alert(result.success ? "Thanks! Message sent." : result.message);
});`;
  const react = `import { useState } from "react";

export default function ContactForm() {
  const [status, setStatus] = useState("");

  async function onSubmit(event) {
    event.preventDefault();
    setStatus("Sending...");
    const formData = new FormData(event.target);
    formData.append("access_key", "${key}");
    const res = await fetch("${SUBMIT_URL}", {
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
}`;
  const astro = `---
// src/components/ContactForm.astro
const ACCESS_KEY = "${key}";
---
<form action="${SUBMIT_URL}" method="POST">
  <input type="hidden" name="access_key" value={ACCESS_KEY} />
  <input type="hidden" name="redirect" value={new URL("/thanks", Astro.site).href} />
  <label>Name <input type="text" name="name" required /></label>
  <label>Email <input type="email" name="email" required /></label>
  <label>Message <textarea name="message" required></textarea></label>
  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" />
  <button type="submit">Send</button>
  ${CREDIT}
</form>`;
  const next = `"use client";
// app/contact/ContactForm.tsx
import { useState, type FormEvent } from "react";

export default function ContactForm() {
  const [status, setStatus] = useState("");

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    formData.append("access_key", "${key}");
    const res = await fetch("${SUBMIT_URL}", { method: "POST", headers: { Accept: "application/json" }, body: formData });
    const result = await res.json();
    setStatus(result.success ? "Thanks! Message sent." : result.message);
  }

  return (
    <form onSubmit={onSubmit}>
      <input type="text" name="name" required />
      <input type="email" name="email" required />
      <textarea name="message" required />
      <button type="submit">Send</button>
      <p>{status}</p>
      ${CREDIT}
    </form>
  );
}`;
  const vue = `<script setup>
import { ref } from "vue";
const status = ref("");

async function onSubmit(event) {
  const formData = new FormData(event.target);
  formData.append("access_key", "${key}");
  const res = await fetch("${SUBMIT_URL}", { method: "POST", headers: { Accept: "application/json" }, body: formData });
  const result = await res.json();
  status.value = result.success ? "Thanks! Message sent." : result.message;
}
</script>

<template>
  <form @submit.prevent="onSubmit">
    <input type="text" name="name" required />
    <input type="email" name="email" required />
    <textarea name="message" required></textarea>
    <button type="submit">Send</button>
    <p>{{ status }}</p>
    ${CREDIT}
  </form>
</template>`;
  const svelte = `<script>
  let status = "";

  async function onSubmit(event) {
    const formData = new FormData(event.currentTarget);
    formData.append("access_key", "${key}");
    const res = await fetch("${SUBMIT_URL}", { method: "POST", headers: { Accept: "application/json" }, body: formData });
    const result = await res.json();
    status = result.success ? "Thanks! Message sent." : result.message;
  }
</script>

<form on:submit|preventDefault={onSubmit}>
  <input type="text" name="name" required />
  <input type="email" name="email" required />
  <textarea name="message" required></textarea>
  <button type="submit">Send</button>
  <p>{status}</p>
  ${CREDIT}
</form>`;
  return { html, js, react, astro, next, vue, svelte };
}

const FRAMEWORKS = [
  { id: "html", label: "HTML" },
  { id: "js", label: "JavaScript" },
  { id: "react", label: "React" },
  { id: "astro", label: "Astro" },
  { id: "next", label: "Next.js" },
  { id: "vue", label: "Vue" },
  { id: "svelte", label: "Svelte" },
] as const;

export default function SetupTab() {
  const form = useFormOutlet();
  const s = snippets(form.accessKey);
  return (
    <div className="content-col space-y-4">
      <SectionPanel
        id="access-key-section"
        icon={<KeyRound />}
        title="Access key"
        description={
          <>
            Send it in a hidden <code className="font-mono text-mist">access_key</code> field. The key is public and safe to use in client-side code: it can
            only submit to this form.
          </>
        }
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <label htmlFor="access-key" className="sr-only">
            Access key
          </label>
          <Input
            id="access-key"
            readOnly
            value={form.accessKey}
            className="font-mono text-sm"
            autoComplete="off"
            spellCheck={false}
            onFocus={(e) => e.currentTarget.select()}
          />
          <CopyButton value={form.accessKey} label="Copy" size="default" />
        </div>
      </SectionPanel>

      <SectionPanel
        id="code"
        icon={<Code2 />}
        title="Integration code"
        description="Pick your stack and paste the code. Every field you add shows up in the email and in Submissions. The example forms end with a small “Form by WebfreeForm” link."
      >
        <Tabs defaultValue="html">
          <TabsList aria-label="Framework">
            {FRAMEWORKS.map((f) => (
              <TabsTrigger key={f.id} value={f.id}>
                {f.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {FRAMEWORKS.map((f) => (
            <TabsContent key={f.id} value={f.id}>
              <CodeBlock code={s[f.id]} label={`${f.label} example`} />
            </TabsContent>
          ))}
        </Tabs>
      </SectionPanel>

      <TestSubmission form={form} />

      <FormSites formId={form.id} />

      <SectionPanel id="next-steps" icon={<ListChecks />} title="Next steps" description="Once the code is on your site, check these.">
        <ul className="-mx-5 border-t border-white/[0.06] sm:-mx-6" aria-label="Next steps">
          <NextStep
            to={`/forms/${form.id}/settings`}
            icon={<Settings2 />}
            title="Settings"
            text="Choose who gets the emails and how spam is handled."
          />
          <NextStep to={`/forms/${form.id}/submissions`} icon={<Inbox />} title="Submissions" text="View, search and export what people send." />
          <NextStep
            to={`/forms/${form.id}/integrations`}
            icon={<Plug />}
            title="Integrations"
            text="Send each submission to a webhook, Slack, Discord and more."
          />
        </ul>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px]/5 text-fog">
          <span className="inline-flex items-center gap-2">
            <LifeBuoy className="size-4 text-ash" aria-hidden="true" />
            <span className="font-[510] text-mist">Need help?</span>
          </span>
          <a href={siteUrl(DOCS.home)} className={HELP_LINK}>
            <BookOpen className="size-3.5" aria-hidden="true" /> Docs
          </a>
          <a href={siteUrl(DOCS.quickstart)} className={HELP_LINK}>
            Quickstart
          </a>
          <a href={siteUrl(DOCS.faq)} className={HELP_LINK}>
            FAQ
          </a>
          <span className="inline-flex items-baseline gap-2">
            <span className="text-mist">Ask AI</span>
            <ComingSoon />
          </span>
        </div>
      </SectionPanel>
    </div>
  );
}

const HELP_LINK =
  "inline-flex items-center gap-1 rounded-[4px] text-mist underline-offset-2 transition-colors duration-150 hover:text-paper hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-soft-lime";

function NextStep({ to, icon, title, text }: { to: string; icon: React.ReactNode; title: string; text: string }) {
  return (
    <li>
      <Link
        to={to}
        className="group flex min-h-14 items-center gap-3 border-b border-white/[0.06] px-5 py-3 transition-colors duration-150 hover:bg-white/[0.03] active:bg-white/[0.05] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-soft-lime sm:px-6"
      >
        <RowTile>{icon}</RowTile>
        <span className="min-w-0 flex-1">
          <span className="block text-sm/5 font-[510] text-bone transition-colors duration-150 group-hover:text-paper">{title}</span>
          <span className="block text-[13px]/5 text-fog">{text}</span>
        </span>
        <ArrowRight className="size-4 shrink-0 text-ash transition-[color,translate] duration-150 group-hover:translate-x-0.5 group-hover:text-paper motion-reduce:group-hover:translate-x-0" aria-hidden="true" />
      </Link>
    </li>
  );
}

function TestSubmission({ form }: { form: FormDetail }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const send = useMutation({
    mutationFn: async () => {
      const res = await fetch(SUBMIT_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          access_key: form.accessKey,
          subject: `Test submission: ${form.name}`,
          name: "Test sender",
          email: "test@example.com",
          message: "This is a test submission sent from the WebfreeForm dashboard.",
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { success?: boolean; message?: string };
      if (!res.ok || !data.success) throw new Error(data.message ?? `Submit failed (${res.status}).`);
      return data;
    },
    onSuccess: () => {
      toast.success("Test submission sent", {
        description: "It shows up in Submissions in a few seconds.",
        action: { label: "Open", onClick: () => navigate(`/forms/${form.id}/submissions`) },
      });
      const refresh = () => {
        qc.invalidateQueries({ queryKey: qk.submissions(form.id) });
        qc.invalidateQueries({ queryKey: qk.form(form.id) });
        qc.invalidateQueries({ queryKey: qk.forms });
        qc.invalidateQueries({ queryKey: qk.dashboard });
        qc.invalidateQueries({ queryKey: qk.me });
      };
      setTimeout(refresh, 2500);
    },
    onError: (e) => toast.error(e.message),
  });
  const paused = form.status !== "active";
  const verified = form.recipients.filter((r) => r.status === "verified").map((r) => r.email);
  return (
    <SectionPanel
      id="test"
      icon={<Send />}
      title="Send a test submission"
      description={
        paused
          ? "This form is paused, so it rejects submissions. Resume it in Settings first."
          : verified.length
            ? `Posts sample fields through the real endpoint with this key. It is stored and emailed to ${verified.join(", ")}.`
            : "Posts sample fields through the real endpoint with this key. Add a verified recipient in Settings to get it by email."
      }
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <Button onClick={() => send.mutate()} disabled={send.isPending || paused} className="self-start sm:self-auto">
          <Send aria-hidden="true" />
          {/* Both labels share one cell, so the button keeps its width while sending. */}
          <span className="grid">
            <span className={cn("col-start-1 row-start-1", send.isPending && "invisible")}>Send test submission</span>
            <span className={cn("col-start-1 row-start-1", !send.isPending && "invisible")}>Sending…</span>
          </span>
        </Button>
        {(send.isSuccess || send.isError) && (
          <p role="status" className="flex items-center gap-2 text-sm">
            {send.isSuccess ? (
              <CheckCircle2 className="size-4 text-soft-lime" aria-hidden="true" />
            ) : (
              <XCircle className="size-4 text-soft-red" aria-hidden="true" />
            )}
            <span className={send.isSuccess ? "text-mist" : "text-soft-red"}>{send.isSuccess ? (send.data.message ?? "Accepted.") : send.error.message}</span>
            {send.isSuccess && (
              <Link to={`/forms/${form.id}/submissions`} className="text-mist underline underline-offset-2 hover:text-paper">
                View in Submissions
              </Link>
            )}
          </p>
        )}
      </div>
    </SectionPanel>
  );
}
