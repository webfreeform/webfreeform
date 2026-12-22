import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ListChecks, Mail, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { EmailFormsPanel } from "../components/app/EmailFormsPanel";
import { SpamHint } from "../components/app/SpamHint";
import { EdgeList, EdgeRow, RowIcon } from "../components/app/List";
import { EmptyState, ErrorCard } from "../components/app/States";
import { SectionCard } from "../components/app/Status";
import { EmailStatus, SwapLabel } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Skeleton } from "../components/ui/skeleton";
import { Input } from "../components/ui/input";
import { Field } from "../components/ui/label";
import { api, errorMessage } from "../lib/api";
import { qk, useEmails, useMe } from "../lib/queries";
import { siteUrl } from "../lib/site";
import { cn, count, fmtRelative } from "../lib/utils";

const RESEND_GAP_MS = 10 * 60_000;

export default function EmailsPage() {
  const emails = useEmails();
  const me = useMe();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [addr, setAddr] = useState("");
  /** The one panel that can be open inside a row. */
  const [panel, setPanel] = useState<{ id: string; kind: "forms" | "remove" } | null>(null);
  const addBtn = useRef<HTMLButtonElement>(null);
  const closeAdd = () => {
    setOpen(false);
    setAddr("");
    add.reset();
    requestAnimationFrame(() => addBtn.current?.focus());
  };
  const refresh = () => {
    qc.invalidateQueries({ queryKey: qk.emails });
    qc.invalidateQueries({ queryKey: ["form"] });
    qc.invalidateQueries({ queryKey: qk.forms });
  };

  const add = useMutation({
    mutationFn: () => api.emails.add(addr),
    onSuccess: () => {
      toast.success("Confirmation email sent", { description: `Ask the owner of ${addr.trim()} to click the link in it. If they can't find it, it may be in their Spam folder.`, duration: 8000 });
      setOpen(false);
      setAddr("");
      refresh();
      requestAnimationFrame(() => addBtn.current?.focus());
    },
  });
  const resend = useMutation({
    mutationFn: (id: string) => api.emails.resend(id),
    onSuccess: () => {
      toast.success("Confirmation email sent again", { description: "If it isn't in the inbox, check the Spam folder." });
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.emails.remove(id),
    onSuccess: (_res, id) => {
      setPanel((p) => (p?.id === id ? null : p)); // another row's panel may be open by now
      toast.success("Email removed from your account and its forms");
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const list = emails.data?.emails;
  return (
    <>
      <SectionCard
        title="Linked emails"
        description="Addresses that can receive your form submissions. Each one confirms by email before it gets anything."
        footer={
          !open && (
            <Button ref={addBtn} onClick={() => setOpen(true)}>
              <Plus aria-hidden="true" /> Add email
            </Button>
          )
        }
      >
        {open && (
          <form
            aria-labelledby="add-email-title"
            className="wff-float-in space-y-4 rounded-[8px] p-4 shadow-card"
            onSubmit={(e) => {
              e.preventDefault();
              add.mutate();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !add.isPending) {
                e.preventDefault();
                closeAdd();
              }
            }}
          >
            <div>
              <h3 id="add-email-title" className="text-sm/5 font-[590] text-paper">
                Add an email
              </h3>
              <p className="mt-1 text-[13px]/5 text-fog">We send a confirmation link to this address. It can receive submissions once someone clicks it.</p>
            </div>
            <Field id="new-email" label="Email address" error={add.error ? errorMessage(add.error) : null}>
              <Input
                id="new-email"
                type="email"
                inputMode="email"
                autoComplete="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="send"
                required
                autoFocus
                value={addr}
                onChange={(e) => setAddr(e.target.value)}
                placeholder="team@example.com"
                aria-invalid={add.isError || undefined}
              />
            </Field>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="secondary" onClick={closeAdd} disabled={add.isPending}>
                Cancel
              </Button>
              <Button type="submit" disabled={add.isPending}>
                <SwapLabel labels={["Send confirmation", "Sending…"]} active={add.isPending ? 1 : 0} />
              </Button>
            </div>
          </form>
        )}
        {emails.isLoading ? (
          <EdgeList label="Linked emails">
            {[0, 1].map((i) => (
              <EdgeRow key={i} twoLine className="hover:bg-transparent active:bg-transparent">
                <RowIcon>
                  <Mail />
                </RowIcon>
                <div className="min-w-0 flex-1 space-y-1.5 py-0.5" aria-hidden="true">
                  <Skeleton className="h-3.5 w-56 max-w-[70%]" />
                  <Skeleton className="h-3 w-32 max-w-[50%]" />
                </div>
              </EdgeRow>
            ))}
          </EdgeList>
        ) : emails.isError ? (
          <ErrorCard error={emails.error} retry={() => emails.refetch()} />
        ) : list && list.length === 0 ? (
          <EmptyState icon={<Mail />} title="No linked emails yet">
            Add an address and confirm it from your inbox. Then use Choose forms to send any or all of your forms to it.
          </EmptyState>
        ) : list ? (
          <EdgeList label="Linked emails">
            {list.map((e) => {
              const openPanel = panel?.id === e.id ? panel.kind : null;
              const canResend = e.status !== "verified" && (!e.verificationSentAt || Date.now() - e.verificationSentAt > RESEND_GAP_MS);
              return (
                <EdgeRow key={e.id} twoLine className="hover:bg-transparent active:bg-transparent">
                  <RowIcon>
                    <Mail />
                  </RowIcon>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="min-w-0 truncate text-start text-sm/5 font-[510] text-bone" dir="auto" title={e.email}>
                        {e.email}
                      </span>
                      <EmailStatus status={e.status} className="shrink-0" />
                    </div>
                    <p className="mt-0.5 text-[13px]/5 text-fog">
                      {e.isAccountEmail && <span className="text-mist">Account email · </span>}
                      {e.status === "pending"
                        ? `Confirmation sent ${fmtRelative(e.verificationSentAt)}. The link lasts 24 hours.${canResend ? "" : " You can resend it after 10 minutes."}`
                        : e.status === "verified" && e.formCount === 0
                          ? "Not used by any form yet. Use Choose forms to add it to several at once."
                          : `Used by ${count(e.formCount, "form")}${e.status === "verified" ? "" : ". It gets nothing until someone confirms it again: use Resend."}`}
                    </p>
                    {e.status === "pending" && <SpamHint who="them" className="mt-3" />}
                    {openPanel === "forms" && (
                      <EmailFormsPanel
                        id={e.id}
                        email={e.email}
                        onDone={(changed) => {
                          setPanel(null);
                          if (changed) refresh();
                          requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-forms="${e.id}"]`)?.focus());
                        }}
                      />
                    )}
                    {openPanel === "remove" && (
                      <RemoveConfirm
                        email={e.email}
                        formCount={e.formCount}
                        pending={remove.isPending}
                        onConfirm={() => remove.mutate(e.id)}
                        onCancel={() => {
                          setPanel(null);
                          requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-remove="${e.id}"]`)?.focus());
                        }}
                      />
                    )}
                  </div>
                  {openPanel ? null : (
                    <div className="icon-line gap-1">
                      {e.status === "verified" && (
                        <Button
                          size="sm"
                          variant="secondary"
                          data-forms={e.id}
                          aria-label={`Choose forms for ${e.email}`}
                          onClick={() => setPanel({ id: e.id, kind: "forms" })}
                        >
                          <ListChecks aria-hidden="true" /> <span className="max-sm:sr-only">Choose forms</span>
                        </Button>
                      )}
                      {e.status !== "verified" && (
                        <Button size="sm" variant="secondary" disabled={!canResend || resend.isPending} onClick={() => resend.mutate(e.id)}>
                          <RefreshCw aria-hidden="true" /> Resend
                        </Button>
                      )}
                      <Button
                        size="iconSm"
                        variant="ghost"
                        className="-mr-2"
                        aria-label={`Remove ${e.email}`}
                        data-remove={e.id}
                        onClick={() => setPanel({ id: e.id, kind: "remove" })}
                      >
                        <Trash2 aria-hidden="true" />
                      </Button>
                    </div>
                  )}
                </EdgeRow>
              );
            })}
          </EdgeList>
        ) : null}
      </SectionCard>

      <SectionCard
        title="Why confirmation?"
        description="We only send submissions to people who agreed to receive them. That keeps your notifications out of spam folders and stops anyone using a form to email strangers."
      >
        <p className="text-[13px]/5 text-fog">
          Your plan allows up to {me.data?.plan.recipientsPerForm ?? 1} recipients per form. Need more?{" "}
          <a href={siteUrl("/contact")} className="text-mist underline-offset-2 transition-colors duration-150 ease-[ease] hover:text-paper hover:underline">
            Contact us
          </a>
          .
        </p>
      </SectionCard>

    </>
  );
}

/** Inline "are you sure" for removing an address, shown inside its row. Focus starts on Cancel; Escape cancels. */
function RemoveConfirm({
  email,
  formCount,
  pending,
  onConfirm,
  onCancel,
}: {
  email: string;
  formCount: number;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => cancelRef.current?.focus(), []);
  return (
    <div
      role="group"
      aria-label={`Remove ${email}`}
      className="wff-float-in mt-3 rounded-[8px] bg-soft-red/[0.06] p-3 shadow-[inset_0_0_0_1px_rgb(255_255_255/0.06)]"
      onKeyDown={(ev) => {
        if (ev.key === "Escape" && !pending) {
          ev.preventDefault();
          onCancel();
        }
      }}
    >
      <p className="text-[13px]/5 text-mist">
        <span className="font-[590] text-paper">Remove this email?</span> It stops getting submissions from all your forms
        {formCount > 0 ? ` (${formCount} form${formCount === 1 ? "" : "s"})` : ""}. Adding it again needs a new confirmation.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" variant="destructive" disabled={pending} onClick={onConfirm}>
          <span className="grid">
            <span className={cn("col-start-1 row-start-1", pending && "invisible")}>Remove</span>
            <span className={cn("col-start-1 row-start-1", !pending && "invisible")}>Removing…</span>
          </span>
        </Button>
        <Button ref={cancelRef} size="sm" variant="secondary" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
