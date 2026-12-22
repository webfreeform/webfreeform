import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Code2, Copy, FileText, GripVertical, Inbox, KeyRound, Mail, MessageSquare, MoreHorizontal, Pause, Play, Plus, Send, Settings, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { CopyButton } from "../components/app/CopyButton";
import { FormStatusBadge } from "../components/app/FormStatusBadge";
import { RecipientPicker } from "../components/app/RecipientPicker";
import { DeletedInUseNotice, RecentlyDeleted } from "../components/app/RecentlyDeleted";
import { EDGE, EDGE_PAD, EdgeList, EdgeRow, ROW_LINK } from "../components/app/List";
import { EmptyState, ErrorCard, LoadingCard, PageHeader } from "../components/app/States";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../components/ui/dropdown-menu";
import { Input } from "../components/ui/input";
import { Field } from "../components/ui/label";
import { ApiError, api, currentWorkspaceId, errorMessage, type FormSummary } from "../lib/api";
import { qk, useEmails, useForms, useMe, usePrefetchForm } from "../lib/queries";
import { canManage } from "../lib/workspace";
import { DOCS, siteUrl } from "../lib/site";
import { cn, count, fmtDate, fmtNumber, fmtRelative, formNameClash } from "../lib/utils";

const maskKey = (k: string) => `${k.slice(0, 8)}••••${k.slice(-4)}`;
const host = (url: string | null) => {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};

type FormsData = Awaited<ReturnType<typeof api.forms.list>>;

/**
 * Drag-and-drop order of the forms list (PUT /api/app/forms/order). The cache is updated at once; the server
 * call follows (keyboard moves are batched for a moment so a run of arrow presses saves once). On error the old
 * order comes back.
 */
function useFormOrder(forms: FormSummary[]) {
  const qc = useQueryClient();
  const [announce, setAnnounce] = useState("");
  const [drag, setDrag] = useState<{ id: string; order: string[]; start: string[] } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  /** An order the server doesn't have yet. */
  const unsaved = useRef<{ ids: string[]; workspace: string | null } | null>(null);
  const before = useRef<FormsData | undefined>(undefined);
  const { mutate } = useMutation({
    mutationFn: (ids: string[]) => api.forms.reorder(ids),
    onError: (e) => {
      if (before.current) qc.setQueryData(qk.forms, before.current);
      toast.error(errorMessage(e));
    },
    onSettled: () => {
      before.current = undefined;
      qc.invalidateQueries({ queryKey: qk.forms });
      qc.invalidateQueries({ queryKey: qk.dashboard });
    },
  });
  const apply = useCallback(
    (ids: string[]) => {
      const prev = qc.getQueryData<FormsData>(qk.forms);
      if (!prev) return;
      before.current ??= prev;
      const byId = new Map(prev.forms.map((f) => [f.id, f]));
      qc.setQueryData<FormsData>(qk.forms, { ...prev, forms: ids.map((id) => byId.get(id)).filter((f): f is FormSummary => !!f) });
    },
    [qc],
  );
  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    // Not after switching workspace: these forms belong to the one before.
    if (unsaved.current?.workspace === currentWorkspaceId()) mutate(unsaved.current.ids);
    unsaved.current = null;
  }, [mutate]);
  const commit = (ids: string[], delay = 0) => {
    void qc.cancelQueries({ queryKey: qk.forms });
    apply(ids);
    unsaved.current = { ids, workspace: currentWorkspaceId() };
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, delay);
  };
  // Leaving the page saves a move that was still waiting.
  useEffect(() => flush, [flush]);

  const ids = drag?.order ?? forms.map((f) => f.id);
  const nameOf = (id: string) => forms.find((f) => f.id === id)?.name ?? "Form";
  const say = (id: string, order: string[]) => setAnnounce(`${nameOf(id)} moved to position ${order.indexOf(id) + 1} of ${order.length}.`);

  /** Move one form by `delta` places (keyboard and the row menu). */
  const move = (id: string, delta: number) => {
    const from = ids.indexOf(id);
    const to = Math.max(0, Math.min(ids.length - 1, from + delta));
    if (from === -1 || from === to) return;
    const next = [...ids];
    next.splice(to, 0, ...next.splice(from, 1));
    commit(next, 600);
    say(id, next);
  };

  const listRef = useRef<HTMLUListElement>(null);
  const handle = {
    onPointerDown: (id: string) => (e: PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      const start = forms.map((f) => f.id);
      setDrag({ id, order: start, start });
    },
    onPointerMove: (e: PointerEvent<HTMLButtonElement>) => {
      if (!drag || !listRef.current) return;
      const rows = [...listRef.current.querySelectorAll<HTMLElement>("[data-form-row]")].filter((r) => r.dataset.formRow !== drag.id);
      const index = rows.filter((r) => {
        const b = r.getBoundingClientRect();
        return b.top + b.height / 2 < e.clientY;
      }).length;
      const rest = drag.order.filter((x) => x !== drag.id);
      rest.splice(index, 0, drag.id);
      if (rest.join() !== drag.order.join()) setDrag({ ...drag, order: rest });
    },
    onPointerUp: () => {
      if (!drag) return;
      if (drag.order.join() !== drag.start.join()) {
        commit(drag.order);
        say(drag.id, drag.order);
      }
      setDrag(null);
    },
    onPointerCancel: () => setDrag(null),
    onKeyDown: (id: string) => (e: KeyboardEvent<HTMLButtonElement>) => {
      const delta = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : e.key === "Home" ? -Infinity : e.key === "End" ? Infinity : 0;
      if (!delta) return;
      e.preventDefault();
      move(id, delta === -Infinity ? -ids.length : delta === Infinity ? ids.length : delta);
      // The row re-renders in its new place; keep focus on its handle.
      requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-form-row="${CSS.escape(id)}"] [data-drag-handle]`)?.focus());
    },
  };
  return { ids, drag, move, handle, listRef, announce };
}

export default function FormsPage() {
  const prefetch = usePrefetchForm();
  const forms = useForms();
  const me = useMe();
  // Members read forms and submissions only (the server refuses the rest); hide what they can't do.
  const manage = !me.data || canManage(me.data);
  const order = useFormOrder(forms.data?.forms ?? []);
  const byId = new Map((forms.data?.forms ?? []).map((f) => [f.id, f]));
  const rows = order.ids.map((id) => byId.get(id)).filter((f): f is FormSummary => !!f);
  const [params, setParams] = useSearchParams();
  // The "New form" dialog lives in the URL (/forms?new=1), which is also how the sidebar and the C shortcut open it.
  const open = manage && params.get("new") === "1";
  const setOpen = (o: boolean) => setParams(o ? { new: "1" } : {}, { replace: true });

  const cols = "md:grid md:grid-cols-[minmax(0,1fr)_200px_110px_100px_76px_88px_36px] md:gap-4";

  return (
    <>
      <PageHeader
        title="Forms"
        actions={
          manage && (
            <Button variant="secondary" size="xs" onClick={() => setOpen(true)} aria-label="New form">
              <Plus aria-hidden="true" /> <span className="max-sm:hidden">New form</span>
            </Button>
          )
        }
      />
      <CreateFormDialog open={open} onOpenChange={setOpen} />
      {forms.data && <DeletedInUseNotice manage={manage} />}
      {forms.isLoading ? (
        <LoadingCard />
      ) : forms.isError ? (
        <ErrorCard error={forms.error} retry={() => forms.refetch()} />
      ) : forms.data && forms.data.forms.length === 0 ? (
        <EmptyState
          icon={<FileText />}
          title="No forms yet"
          cards={[
            { icon: <Mail />, title: "Contact form", meta: "Name, email, message" },
            { icon: <Send />, title: "Newsletter signup", meta: "One email field" },
            { icon: <MessageSquare />, title: "Feedback form", meta: "Rating and comment" },
          ]}
          action={
            manage && (
              <Button size="pillLg" onClick={() => setOpen(true)}>
                <Plus aria-hidden="true" /> New form
              </Button>
            )
          }
          secondaryAction={
            <Button asChild size="pillLg" variant="secondary">
              <a href={siteUrl(DOCS.htmlForms)}>Browse form templates</a>
            </Button>
          }
        >
          Each form has its own access key, settings and submissions. Start with one, add more any time.
        </EmptyState>
      ) : forms.data ? (
        <section aria-label="Forms">
          <div className={cn(EDGE, EDGE_PAD, cols, "hidden h-8 items-center text-[13px] text-fog")} aria-hidden="true">
            <span>Name</span>
            <span>Access key</span>
            <span>Created</span>
            <span className="text-right">Submissions</span>
            <span>Status</span>
            <span className="col-span-2 text-right">Actions</span>
          </div>
          <p className="sr-only" aria-live="polite">
            {order.announce}
          </p>
          <EdgeList label="Forms" listRef={order.listRef}>
            {rows.map((f, i) => (
              // Two-line rows: every cell sits on the name line (h-5 / leading-5), never centred on the block (grid P1-4).
              <EdgeRow
                key={f.id}
                twoLine
                data-form-row={f.id}
                className={cn(cols, "md:min-h-14", order.drag?.id === f.id && "z-20 bg-white/[0.05] shadow-[inset_2px_0_0_var(--color-soft-lime)]")}
              >
                {manage && rows.length > 1 && (
                  <button
                    type="button"
                    data-drag-handle
                    aria-label={`Reorder ${f.name}`}
                    aria-describedby="forms-reorder-hint"
                    title="Drag to reorder"
                    onPointerDown={order.handle.onPointerDown(f.id)}
                    onPointerMove={order.handle.onPointerMove}
                    onPointerUp={order.handle.onPointerUp}
                    onPointerCancel={order.handle.onPointerCancel}
                    onKeyDown={order.handle.onKeyDown(f.id)}
                    className={cn(
                      "absolute top-3.5 left-0 z-10 hidden h-5 w-6 touch-none items-center justify-center rounded-[4px] text-ash transition-[color,opacity] duration-150 select-none md:flex",
                      "cursor-grab opacity-0 group-hover/row:opacity-100 hover:text-paper focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-soft-lime active:cursor-grabbing",
                      order.drag?.id === f.id && "text-paper opacity-100",
                    )}
                  >
                    <GripVertical className="size-4" aria-hidden="true" />
                  </button>
                )}
                <div className="min-w-0 flex-1">
                  <Link
                    to={`/forms/${f.id}/setup`}
                    dir="auto"
                    title={f.name}
                    onPointerEnter={() => prefetch(f.id)}
                    onFocus={() => prefetch(f.id)}
                    className={cn(ROW_LINK, "block truncate text-start text-sm/5 font-[510] text-bone transition-colors duration-150 group-hover/row:text-paper")}
                  >
                    {f.name}
                  </Link>
                  <p className="truncate text-[13px]/5 text-fog tabular-nums md:hidden">
                    {f.status !== "active" ? `${f.status === "paused" ? "Paused" : "Blocked"} · ` : ""}
                    {count(f.submissionCount, "submission")} · {fmtRelative(f.createdAt)}
                    {host(f.website) ? ` · ${host(f.website)}` : ""}
                  </p>
                  {host(f.website) && <p className="hidden truncate text-[13px]/5 text-fog md:block">{host(f.website)}</p>}
                  {f.recipientCount === 0 && <p className="text-[13px]/5 text-soft-amber">No recipients</p>}
                </div>
                <div className="hidden h-5 min-w-0 items-center gap-1 md:flex">
                  <code className="truncate font-mono text-[12.5px]/5 text-fog">{maskKey(f.accessKey)}</code>
                  <span className="row-actions relative z-10">
                    <CopyButton value={f.accessKey} label={`Copy access key of ${f.name}`} iconOnly variant="ghost" />
                  </span>
                </div>
                <span className="hidden text-[13px]/5 text-fog tabular-nums md:block">{fmtDate(f.createdAt, false)}</span>
                <span className={cn("hidden text-right text-[13px]/5 tabular-nums md:block", f.submissionCount > 0 ? "text-mist" : "text-ash")}>
                  {fmtNumber(f.submissionCount)}
                </span>
                <span className="hidden h-5 items-center md:flex">
                  <FormStatusBadge status={f.status} />
                </span>
                <div className="relative z-10 flex h-5 items-center justify-end max-md:ml-auto">
                  {manage && (
                    <Button asChild variant="ghost" size="xs" className="text-mist max-md:h-11 max-md:px-3">
                      <Link to={`/forms/${f.id}/settings`} aria-label={`Manage ${f.name}`}>
                        <Settings aria-hidden="true" /> Manage
                      </Link>
                    </Button>
                  )}
                </div>
                <div className="relative z-10 flex h-5 items-center justify-end">
                  <FormActions
                    form={f}
                    manage={manage}
                    onMove={manage && rows.length > 1 ? (d) => order.move(f.id, d) : undefined}
                    first={i === 0}
                    last={i === rows.length - 1}
                  />
                </div>
              </EdgeRow>
            ))}
          </EdgeList>
          {manage && rows.length > 1 && (
            <p id="forms-reorder-hint" className="sr-only">
              Use the arrow keys to move the form up or down.
            </p>
          )}
        </section>
      ) : null}
      {forms.data && <RecentlyDeleted manage={manage} />}
    </>
  );
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

/** Row menu. Delete never opens a dialog here: it takes you to the form's Settings, Danger zone. */
function FormActions({
  form,
  manage,
  onMove,
  first,
  last,
}: {
  form: FormSummary;
  manage: boolean;
  onMove?: (delta: number) => void;
  first: boolean;
  last: boolean;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: qk.forms });
    qc.invalidateQueries({ queryKey: qk.dashboard });
    qc.invalidateQueries({ queryKey: qk.form(form.id) });
  };
  const dup = useMutation({
    mutationFn: () => api.forms.duplicate(form.id),
    onSuccess: (r) => {
      invalidate();
      toast.success("Form duplicated", { description: "The copy has its own access key." });
      navigate(`/forms/${r.form.id}/setup`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const pause = useMutation({
    mutationFn: (paused: boolean) => api.forms.setPaused(form.id, paused),
    onSuccess: (_r, paused) => {
      invalidate();
      toast.success(paused ? "Form paused. New submissions are rejected." : "Form is accepting submissions again.");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const copyKey = async () => {
    if (await copyText(form.accessKey)) toast.success("Access key copied", { id: "copy" });
    else toast.error("Could not copy. Select the key and copy it by hand.");
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="iconSm" className="max-md:size-11" aria-label={`More actions for ${form.name}`}>
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuItem onSelect={() => navigate(`/forms/${form.id}/setup`)}>
          <Code2 aria-hidden="true" /> Open setup
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => navigate(`/forms/${form.id}/submissions`)}>
          <Inbox aria-hidden="true" /> Submissions
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void copyKey()}>
          <KeyRound aria-hidden="true" /> Copy access key
        </DropdownMenuItem>
        {onMove && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onMove(-1)} disabled={first}>
              <ArrowUp aria-hidden="true" /> Move up
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onMove(1)} disabled={last}>
              <ArrowDown aria-hidden="true" /> Move down
            </DropdownMenuItem>
          </>
        )}
        {manage && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => dup.mutate()} disabled={dup.isPending}>
              <Copy aria-hidden="true" /> Duplicate
            </DropdownMenuItem>
            {form.status === "paused" ? (
              <DropdownMenuItem onSelect={() => pause.mutate(false)} disabled={pause.isPending}>
                <Play aria-hidden="true" /> Resume
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem onSelect={() => pause.mutate(true)} disabled={pause.isPending || form.status === "blocked"}>
                <Pause aria-hidden="true" /> Pause
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="danger" onSelect={() => navigate(`/forms/${form.id}/settings#danger`)}>
              <Trash2 aria-hidden="true" /> Delete…
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** "example.com/contact" or "localhost:3000" become full URLs (the API wants http or https). */
const withScheme = (v: string) => {
  const t = v.trim();
  if (!t || /^[a-z][a-z\d+.-]*:\/\//i.test(t)) return t || undefined;
  return `${/^(localhost|127\.0\.0\.1)(:|\/|$)/i.test(t) ? "http" : "https"}://${t}`;
};

export function CreateFormDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const me = useMe();
  const emails = useEmails();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [website, setWebsite] = useState("");
  const [recipients, setRecipients] = useState<string[] | null>(null);
  const existing = useForms();
  const clash = formNameClash(existing.data?.forms, name);
  const limit = me.data?.plan.recipientsPerForm ?? 1;
  const verified = (emails.data?.emails ?? []).filter((e) => e.status === "verified");
  const fallback = verified.find((e) => e.isAccountEmail) ?? verified[0];
  // Default selection: the account email (or the first verified address).
  const selected = recipients ?? (fallback ? [fallback.id] : []);

  const reset = () => {
    setName("");
    setWebsite("");
    setRecipients(null);
  };

  const create = useMutation({
    mutationFn: () => api.forms.create({ name: name.trim() || "Untitled form", website: withScheme(website), recipientIds: selected }),
    onSuccess: async (res) => {
      await Promise.all([qc.invalidateQueries({ queryKey: qk.forms }), qc.invalidateQueries({ queryKey: qk.dashboard })]);
      toast.success("Form created");
      onOpenChange(false);
      reset();
      navigate(`/forms/${res.form.id}/setup`);
    },
  });
  const err = create.error instanceof ApiError ? create.error : create.error ? new ApiError(0, errorMessage(create.error)) : null;

  return (
    <Dialog open={open} onOpenChange={(o) => (onOpenChange(o), !o && create.reset())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New form</DialogTitle>
          <DialogDescription>Name it and say where it lives. You get an access key straight away.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <Field id="form-name" label="Form name" error={clash ?? (err?.field === "name" ? err.message : null)}>
            <Input id="form-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Contact form" maxLength={120} required autoFocus autoComplete="off" enterKeyHint="next" />
          </Field>
          <Field
            id="form-website"
            label="Website URL"
            hint={
              <>
                The page where the form will live. Type <code className="font-mono text-mist">localhost</code> while testing.
              </>
            }
            error={err?.field === "website" ? err.message : null}
          >
            <Input
              id="form-website"
              type="text"
              inputMode="url"
              autoComplete="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="next"
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
              placeholder="example.com/contact"
            />
          </Field>
          <RecipientPicker
            emails={verified}
            value={selected}
            onChange={setRecipients}
            limit={limit}
            idPrefix="new-rcpt"
            legend={`Send submissions to (${selected.length} of ${limit})`}
            loading={emails.isLoading}
            error={err?.field === "recipientIds" ? err.message : null}
          />
          {err && !err.field && (
            <p role="alert" className="text-sm text-soft-red">
              {err.message}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={create.isPending || selected.length === 0 || !!clash}>
              {create.isPending ? "Creating…" : "Create form"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
