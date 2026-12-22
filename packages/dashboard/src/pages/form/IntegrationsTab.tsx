import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, BookOpen, History, Plug, Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";
import { ConfirmDialog } from "../../components/app/ConfirmDialog";
import { RowTile } from "../../components/app/List";
import { SectionPanel } from "../../components/app/SectionPanel";
import { ErrorCard, LoadingCard } from "../../components/app/States";
import { ComingSoon, SettingsColumn } from "../../components/app/Status";
import { DeliveryLog } from "../../components/integrations/DeliveryLog";
import { FieldsDialog, SecretDialog } from "../../components/integrations/Dialogs";
import { IntegrationItem, type ItemAction } from "../../components/integrations/IntegrationItem";
import { integrationLabel, TYPES, type TypeMeta } from "../../components/integrations/meta";
import { SheetsDialog, type SheetsDialogState } from "../../components/integrations/SheetsDialog";
import { TelegramDialog } from "../../components/integrations/TelegramDialog";
import { Button } from "../../components/ui/button";
import { api, errorMessage, type IntegrationsData, type IntegrationSummary } from "../../lib/api";
import { qk } from "../../lib/queries";
import { siteUrl } from "../../lib/site";
import { useFormOutlet } from "./FormLayout";

type UrlType = "webhook" | "slack" | "discord";
type DialogState =
  | { kind: "add"; type: UrlType }
  | { kind: "url"; i: IntegrationSummary }
  | { kind: "rename"; i: IntegrationSummary }
  | { kind: "sheet"; i: IntegrationSummary }
  | { kind: "delete"; i: IntegrationSummary }
  | { kind: "telegram"; chat?: string | null }
  | null;

const URL_COPY: Record<UrlType, { title: string; description: string; label: string; placeholder: string; hint: string }> = {
  webhook: {
    title: "Add a webhook",
    description: "We POST each clean submission to this URL as signed JSON. You get the signing secret on the next screen.",
    label: "Webhook URL",
    placeholder: "https://example.com/hooks/forms",
    hint: "HTTPS only, on a public hostname. Redirects are not followed.",
  },
  slack: {
    title: "Add Slack",
    description: "In Slack, create an incoming webhook for the channel you want, then paste its URL here.",
    label: "Slack webhook URL",
    placeholder: "https://hooks.slack.com/services/…",
    hint: "It starts with https://hooks.slack.com/services/",
  },
  discord: {
    title: "Add Discord",
    description: "In Discord, open the channel settings, then Integrations, then Webhooks. Create one and copy its URL.",
    label: "Discord webhook URL",
    placeholder: "https://discord.com/api/webhooks/…",
    hint: "It starts with https://discord.com/api/webhooks/",
  },
};

const GOOGLE_ERRORS: Record<string, string> = {
  denied: "Google sign-in was cancelled.",
  wrong_user: "Sign in to the dashboard with the account that started the connection, then try again.",
  invalid_state: "That Google link expired. Try connecting again.",
  exchange_failed: "Google did not finish the connection. Try again.",
  scope: "Allow access to the files you pick, then try again.",
  unavailable: "Google Sheets is not available on this server yet.",
};

export default function IntegrationsTab() {
  const form = useFormOutlet();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [logFilter, setLogFilter] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const q = useQuery({ queryKey: qk.integrations(form.id), queryFn: () => api.integrations.list(form.id) });
  const refresh = useCallback(() => {
    void qc.invalidateQueries({ queryKey: qk.integrations(form.id) });
    void qc.invalidateQueries({ queryKey: ["deliveries", form.id] });
  }, [qc, form.id]);
  const close = () => setDialog(null);

  const toggle = useMutation({
    mutationFn: ({ i, enabled }: { i: IntegrationSummary; enabled: boolean }) => api.integrations.update(form.id, i.id, { enabled }),
    onSuccess: (res) => {
      toast.success(res.integration.enabled ? "Switched on" : "Switched off");
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const test = useMutation({
    mutationFn: (i: IntegrationSummary) => api.integrations.test(form.id, i.id),
    onSuccess: ({ delivery }) => {
      if (delivery.status === "sent") toast.success("Test sent");
      else toast.error(delivery.error ? `Test failed: ${delivery.error}` : "Test failed");
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const isBusy = (id: string) => (toggle.isPending && toggle.variables.i.id === id) || (test.isPending && test.variables.id === id);

  const rotate = useMutation({
    mutationFn: (i: IntegrationSummary) => api.integrations.rotateSecret(form.id, i.id),
    onSuccess: (r) => setSecret(r.signingSecret),
    onError: (e) => toast.error(errorMessage(e)),
  });

  const remove = useMutation({
    mutationFn: (i: IntegrationSummary) => api.integrations.remove(form.id, i.id),
    onSuccess: () => {
      toast.success("Integration removed");
      setLogFilter(null);
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const google = useMutation({
    mutationFn: () => api.integrations.googleStart(form.id),
    onSuccess: (r) => window.location.assign(r.authUrl),
    onError: (e) => toast.error(errorMessage(e)),
  });

  const [sheets, setSheets] = useState<SheetsDialogState>(null);

  // Back from Google: open the Picker for the new connection, or explain what went wrong. Runs once per return.
  const handled = useRef(false);
  useEffect(() => {
    const result = params.get("google");
    if (!result || handled.current) return;
    handled.current = true;
    const integration = params.get("integration");
    const next = new URLSearchParams(params);
    next.delete("google");
    next.delete("integration");
    setParams(next, { replace: true });
    if (result === "connected" && integration) {
      setSheets({ kind: "choose", integrationId: integration });
    } else {
      toast.error(GOOGLE_ERRORS[result] ?? "Google did not finish the connection. Try again.");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onAction = (i: IntegrationSummary, a: ItemAction) => {
    switch (a) {
      case "test":
        return test.mutate(i);
      case "rotate":
        return rotate.mutate(i);
      case "pick":
        return setSheets({ kind: "choose", integrationId: i.id, current: i });
      case "format":
        return setSheets({ kind: "format", i });
      case "open":
        if (i.display.link) window.open(i.display.link, "_blank", "noopener,noreferrer");
        return;
      case "code":
        return setDialog({ kind: "telegram", chat: i.display.input ?? null });
      case "log":
        setLogFilter(i.id);
        requestAnimationFrame(() => {
          const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          logRef.current?.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
        });
        return;
      case "url":
      case "rename":
      case "sheet":
      case "delete":
        return setDialog({ kind: a, i });
    }
  };

  const onAdd = (t: TypeMeta) => {
    if (t.type === "telegram") setDialog({ kind: "telegram" });
    else if (t.type === "google_sheets") google.mutate(); // straight to Google; the choice comes after
    else setDialog({ kind: "add", type: t.type as UrlType });
  };

  const data = q.data as (IntegrationsData & { ok: true }) | undefined;
  const all = data?.integrations ?? [];
  const atCap = data ? all.length >= data.maxPerForm : true;

  return (
    <SettingsColumn>
      <div className="space-y-4">
        <SectionPanel
          id="integrations"
          icon={<Plug />}
          title="Integrations"
          description="Send each submission to the tools you already use. Spam is never sent."
          badge={data ? <span className="text-[12.5px] text-fog tabular-nums">{all.length} of {data.maxPerForm} used</span> : undefined}
        >
          {q.isPending ? (
            <LoadingCard rows={5} />
          ) : q.isError ? (
            <ErrorCard error={q.error} retry={() => void q.refetch()} />
          ) : (
            <ul className="-mx-5 border-t border-white/[0.06] sm:-mx-6" aria-label="Integrations">
              {/* Live integrations first; "Coming soon" ones always go to the end. */}
              {[...TYPES].sort((a, b) => Number(!data!.available[a.type]) - Number(!data!.available[b.type])).map((t) => {
                const available = data!.available[t.type];
                const mine = all.filter((i) => i.type === t.type);
                const adding = t.type === "google_sheets" && google.isPending;
                return (
                  <li key={t.type} className="border-b border-white/[0.06] px-5 py-3 sm:px-6">
                    <div className="flex flex-wrap items-start gap-3">
                      <RowTile muted={!available}>{t.icon}</RowTile>
                      <div className="min-w-0 flex-1 basis-48">
                        <div className="flex flex-wrap items-baseline gap-x-2">
                          <h3 className="text-sm/5 font-[510] text-bone">{t.name}</h3>
                          {!available && <ComingSoon />}
                        </div>
                        <p className="text-[13px]/5 text-fog">{t.description}</p>
                      </div>
                      <Button
                        variant="secondary"
                        size="xs"
                        className="max-sm:ml-11"
                        disabled={!available || atCap || adding}
                        title={atCap && available ? `A form can have up to ${data!.maxPerForm} integrations.` : undefined}
                        onClick={() => onAdd(t)}
                        aria-label={`${t.add}${!available ? " (coming soon)" : ""}`}
                      >
                        <Plus aria-hidden="true" />
                        {adding ? "Connecting…" : t.type === "telegram" || t.type === "google_sheets" ? "Connect" : "Add"}
                      </Button>
                    </div>
                    {mine.length > 0 && (
                      <ul className="mt-1 divide-y divide-white/[0.06]" aria-label={`${t.name} connections`}>
                        {mine.map((i) => (
                          <IntegrationItem
                            key={i.id}
                            i={i}
                            available={available}
                            busy={isBusy(i.id)}
                            onToggle={(enabled) => toggle.mutate({ i, enabled })}
                            onAction={(a) => onAction(i, a)}
                          />
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]/5 text-fog">
            <a
              href={siteUrl("/docs/features/webhooks")}
              className="inline-flex items-center gap-1 text-mist underline-offset-2 transition-colors duration-150 hover:text-paper hover:underline"
            >
              <BookOpen className="size-3.5" aria-hidden="true" /> How integrations work
            </a>
            <a
              href={siteUrl("/contact?topic=integration")}
              className="inline-flex items-center gap-1 text-mist underline-offset-2 transition-colors duration-150 hover:text-paper hover:underline"
            >
              Request an integration <ArrowRight className="size-3.5" aria-hidden="true" />
            </a>
          </div>
        </SectionPanel>

        <div ref={logRef} className="scroll-mt-20">
          <SectionPanel id="deliveries" icon={<History />} title="Delivery log" description="Every attempt in the last 90 days, newest first.">
            {data && <DeliveryLog formId={form.id} integrations={all} filter={logFilter} onFilter={setLogFilter} />}
          </SectionPanel>
        </div>
      </div>

      {/* Add a webhook, Slack or Discord */}
      <FieldsDialog
        open={dialog?.kind === "add"}
        onOpenChange={(o) => !o && close()}
        title={dialog?.kind === "add" ? URL_COPY[dialog.type].title : ""}
        description={dialog?.kind === "add" ? URL_COPY[dialog.type].description : undefined}
        fields={
          dialog?.kind === "add"
            ? [
                { key: "url", label: URL_COPY[dialog.type].label, placeholder: URL_COPY[dialog.type].placeholder, hint: URL_COPY[dialog.type].hint, type: "url", required: true },
                { key: "name", label: "Name (optional)", placeholder: "Sales channel", maxLength: 80 },
              ]
            : []
        }
        submitLabel="Add"
        pendingLabel="Checking…"
        onSubmit={async (v) => {
          if (dialog?.kind !== "add") return;
          const res = await api.integrations.create(form.id, { type: dialog.type, url: v.url!.trim(), name: v.name?.trim() || undefined });
          close();
          refresh();
          if (res.signingSecret) setSecret(res.signingSecret);
          else toast.success("Integration added");
        }}
      />

      {/* Change URL */}
      <FieldsDialog
        open={dialog?.kind === "url"}
        onOpenChange={(o) => !o && close()}
        title="Change URL"
        description="For your security we never show the saved URL. Paste the new one."
        fields={dialog?.kind === "url" ? [{ key: "url", label: URL_COPY[dialog.i.type as UrlType].label, placeholder: URL_COPY[dialog.i.type as UrlType].placeholder, type: "url", required: true }] : []}
        submitLabel="Save"
        pendingLabel="Checking…"
        onSubmit={async (v) => {
          if (dialog?.kind !== "url") return;
          await api.integrations.update(form.id, dialog.i.id, { url: v.url!.trim() });
          close();
          refresh();
          toast.success("URL saved");
        }}
      />

      {/* Rename */}
      <FieldsDialog
        open={dialog?.kind === "rename"}
        onOpenChange={(o) => !o && close()}
        title="Rename"
        description="Only you see this name."
        fields={dialog?.kind === "rename" ? [{ key: "name", label: "Name", initial: dialog.i.name ?? "", placeholder: integrationLabel(dialog.i), maxLength: 80 }] : []}
        submitLabel="Save"
        pendingLabel="Saving…"
        onSubmit={async (v) => {
          if (dialog?.kind !== "rename") return;
          await api.integrations.update(form.id, dialog.i.id, { name: v.name?.trim() || null });
          close();
          refresh();
          toast.success("Name saved");
        }}
      />

      {/* Sheet (tab) name */}
      <FieldsDialog
        open={dialog?.kind === "sheet"}
        onOpenChange={(o) => !o && close()}
        title="Change sheet"
        description="The tab in the spreadsheet that gets the rows. It must already exist."
        fields={dialog?.kind === "sheet" ? [{ key: "sheetName", label: "Sheet name", initial: dialog.i.display.sheet ?? "", required: true, maxLength: 100 }] : []}
        submitLabel="Save"
        pendingLabel="Checking…"
        onSubmit={async (v) => {
          if (dialog?.kind !== "sheet") return;
          await api.integrations.update(form.id, dialog.i.id, { sheetName: v.sheetName!.trim() });
          close();
          refresh();
          toast.success("Sheet saved");
        }}
      />

      <ConfirmDialog
        open={dialog?.kind === "delete"}
        onOpenChange={(o) => !o && close()}
        title="Remove this integration?"
        description={
          dialog?.kind === "delete"
            ? `${integrationLabel(dialog.i)} stops getting submissions, and its delivery log is deleted. This can't be undone.`
            : ""
        }
        confirmLabel="Remove"
        pending={remove.isPending}
        onConfirm={async () => {
          if (dialog?.kind === "delete") await remove.mutateAsync(dialog.i);
        }}
      />

      <TelegramDialog
        formId={form.id}
        open={dialog?.kind === "telegram"}
        onOpenChange={(o) => {
          if (!o) {
            close();
            refresh();
          }
        }}
        verifyChat={dialog?.kind === "telegram" ? (dialog.chat ?? null) : null}
      />

      <SheetsDialog
        formId={form.id}
        formName={form.name}
        state={sheets}
        onClose={() => setSheets(null)}
        onDone={(i) => setSheets({ kind: "done", i })}
      />

      <SecretDialog secret={secret} onClose={() => setSecret(null)} />
    </SettingsColumn>
  );
}

