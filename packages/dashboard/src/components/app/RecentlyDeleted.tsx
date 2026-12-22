import { useMutation, useMutationState, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { RotateCcw, TriangleAlert } from "lucide-react";
import { useEffect } from "react";
import { toast } from "sonner";
import { api, errorMessage, type DeletedFormSummary } from "../../lib/api";
import { qk, useDeletedForms } from "../../lib/queries";
import { cn, count, fmtDate, fmtRelative } from "../../lib/utils";
import { SwapLabel } from "../ui/badge";
import { Button } from "../ui/button";
import { EDGE, EDGE_PAD, EdgeList, EdgeRow, GroupHeader } from "./List";

const DAY = 86_400_000;

/** "webfreeform.com/contact" from a stored origin or page URL; null when there is nothing readable. */
export function pageLabel(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.host + (u.pathname === "/" ? "" : u.pathname);
  } catch {
    return null;
  }
}

/** "1 message was turned away just now from site.example/contact" / "3 messages were turned away, the last one 2 days ago". */
export function missedText(m: NonNullable<DeletedFormSummary["missed"]>): string {
  const when = fmtRelative(m.lastAt).toLowerCase();
  const from = pageLabel(m.from);
  return m.count === 1
    ? `1 message was turned away ${when}${from ? ` from ${from}` : ""}`
    : `${count(m.count, "message")} were turned away, the last one ${when}${from ? ` from ${from}` : ""}`;
}

/** "example.com" from a stored website URL, or null. */
export const hostOf = (url: string | null) => {
  try {
    return url ? new URL(url).host : null;
  } catch {
    return null;
  }
};

/**
 * Restore a deleted form, refresh the lists and say what happened. A plain function (not a mutation hook) so the
 * "Undo" on the delete toast still works after the page that deleted the form has gone.
 */
export async function restoreDeletedForm(qc: QueryClient, f: { id: string; name: string }): Promise<void> {
  try {
    const { form } = await api.forms.restore(f.id);
    void qc.invalidateQueries({ queryKey: qk.dashboard });
    const listed = qc.invalidateQueries({ queryKey: qk.forms }); // also refreshes the Recently deleted list
    toast.success(form.renamed ? `Restored as "${form.name}"` : `"${form.name}" is back`, {
      description: form.renamed
        ? `A newer form is already called "${f.name}". The access key works again within a minute.`
        : "Its access key works again within a minute, so sites that use it need no change.",
    });
    if (form.deliverableRecipients === 0) {
      toast.warning("Nobody gets this form's emails", { description: "Add a recipient in its Settings. Until then its submissions are only stored." });
    }
    await listed; // the caller stays busy until the form has left the deleted list, so it can't be restored twice
  } catch (e) {
    toast.error(errorMessage(e));
  }
}

/** The notice and the list below can show the same form, so they share one "restoring" state. */
function useRestore() {
  const qc = useQueryClient();
  const mutationKey = ["restore-form"];
  const { mutate: restore } = useMutation({ mutationKey, mutationFn: (f: DeletedFormSummary) => restoreDeletedForm(qc, f) });
  const [pending = null] = useMutationState({
    filters: { mutationKey, status: "pending" },
    select: (m) => (m.state.variables as DeletedFormSummary).id,
  });
  return { restore, pending };
}

/** A website sent this deleted form something in the last week. */
const stillUsed = (f: DeletedFormSummary) => !!f.missed && Date.now() - f.missed.lastAt < 7 * DAY;

function RestoreButton({ f, pending, onRestore }: { f: DeletedFormSummary; pending: string | null; onRestore: (f: DeletedFormSummary) => void }) {
  const busy = pending === f.id;
  return (
    <Button
      variant="secondary"
      size="xs"
      className="shrink-0 max-md:h-11 max-md:px-3"
      disabled={pending !== null}
      onClick={() => onRestore(f)}
      aria-label={`Restore ${f.name}`}
    >
      <RotateCcw aria-hidden="true" /> <SwapLabel labels={["Restore", "Restoring…"]} active={busy ? 1 : 0} />
    </Button>
  );
}

/** Top of the Forms page: deleted forms a website still sends messages to. Easy to miss in the list below. */
export function DeletedInUseNotice({ manage }: { manage: boolean }) {
  const deleted = useDeletedForms();
  const { restore, pending } = useRestore();
  const list = (deleted.data?.forms ?? []).filter(stillUsed);
  if (!list.length) return null;
  return (
    <div className="mb-5 space-y-2" role="status">
      {list.map((f) => (
        <div key={f.id} className="flex flex-col gap-3 rounded-[10px] border border-soft-amber/20 bg-soft-amber/[0.05] p-3.5 sm:flex-row sm:items-center">
          <TriangleAlert className="icon-line size-4 shrink-0 text-soft-amber max-sm:hidden" aria-hidden="true" />
          <p className="min-w-0 flex-1 text-[13px]/5 text-mist [overflow-wrap:anywhere]">
            <span className="font-[590] text-paper">
              <span dir="auto">"{f.name}"</span> is deleted, but a website still sends it messages.
            </span>{" "}
            {missedText(f.missed!)}. Restore it to keep its access key.
          </p>
          {manage && <RestoreButton f={f} pending={pending} onRestore={restore} />}
        </div>
      ))}
    </div>
  );
}

/** Bottom of the Forms page: everything deleted in the last 30 days, with Restore. */
export function RecentlyDeleted({ manage }: { manage: boolean }) {
  const deleted = useDeletedForms();
  const { restore, pending } = useRestore();
  const forms = deleted.data?.forms ?? [];
  const shown = forms.length > 0;

  // Links in the "still getting messages" emails end in #recently-deleted.
  useEffect(() => {
    if (shown && window.location.hash === "#recently-deleted") {
      document.getElementById("recently-deleted")?.scrollIntoView({ block: "start" });
    }
  }, [shown]);

  if (!shown) return null;
  return (
    <section aria-labelledby="recently-deleted" className="mt-10">
      <GroupHeader id="recently-deleted">Recently deleted</GroupHeader>
      <p className={cn(EDGE, EDGE_PAD, "pb-3 text-[13px]/5 text-fog")}>
        You can restore a deleted form for 30 days. It comes back with its settings, its submissions and the same access key.
      </p>
      <EdgeList label="Recently deleted forms">
        {forms.map((f) => {
          const site = hostOf(f.website);
          return (
            <EdgeRow key={f.id} twoLine>
              <div className="min-w-0 flex-1">
                <p dir="auto" title={f.name} className="truncate text-sm/5 font-[510] text-mist">
                  {f.name}
                </p>
                <p className="text-[13px]/5 text-fog tabular-nums">
                  <span className="whitespace-nowrap">Deleted {fmtDate(f.deletedAt, false)}</span> ·{" "}
                  <span className="whitespace-nowrap">restore by {fmtDate(f.restoreUntil, false)}</span>
                  {site ? <span className="max-sm:hidden"> · {site}</span> : null}
                </p>
                {f.missed && <p className="text-[13px]/5 text-soft-amber [overflow-wrap:anywhere]">{missedText(f.missed)}</p>}
              </div>
              {manage && <RestoreButton f={f} pending={pending} onRestore={restore} />}
            </EdgeRow>
          );
        })}
      </EdgeList>
    </section>
  );
}
