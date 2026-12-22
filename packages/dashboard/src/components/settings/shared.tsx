import { notifyManager, useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { ApiError, api, errorMessage, type FormDetail, type SettingsPatch } from "../../lib/api";
import { qk } from "../../lib/queries";
import { SectionPanel } from "../app/SectionPanel";
import { Button } from "../ui/button";
import { SwapLabel } from "../ui/badge";

/** Two equal columns on the 760 grid: a half-width control spans exactly 6 of 12. */
export const HALF = "grid gap-4 sm:grid-cols-2";
export const NO_AUTOFIX = { autoCapitalize: "none", autoCorrect: "off", spellCheck: false } as const;

/** Saves one section's partial patch. Each section keeps its own draft and Save button. */
export function useSave(form: FormDetail, label: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: SettingsPatch) => api.forms.updateSettings(form.id, patch),
    onSuccess: (res) => {
      qc.setQueryData(qk.form(form.id), { ok: true, form: res.form });
      qc.invalidateQueries({ queryKey: qk.forms });
      qc.invalidateQueries({ queryKey: qk.dashboard });
      qc.invalidateQueries({ queryKey: qk.formSites(form.id) }); // allowed domains decide which sites count as turned away
      toast.success(`${label} saved`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
}

export const fieldError = (m: { error: unknown }, field: string) =>
  m.error instanceof ApiError && m.error.field === field ? m.error.message : null;

/**
 * A section's unsaved edits, laid over the saved values. Only what was edited is state, so a refresh of the form
 * (another section saved, a refetch) shows through everywhere else and never wipes what someone is typing.
 *
 * `sent()` goes with the save: `save.mutate(patch, sent())`. Once it succeeds the edits it carried are dropped, and
 * anything typed meanwhile stays, also when it puts back the value from before the save.
 */
export function useDraft<T extends object>(saved: T) {
  const [edits, setEdits] = useState<Partial<T>>({});
  const saving = useRef(false);
  const d: T = { ...saved, ...edits };
  const set = <K extends keyof T>(k: K, v: T[K]) =>
    setEdits((e) => {
      const { [k]: _, ...rest } = e;
      return (Object.is(v, saved[k]) && !saving.current ? rest : { ...rest, [k]: v }) as Partial<T>;
    });
  const sent = () => {
    saving.current = true;
    return {
      // Scheduled after the saved form has reached the screen, so the old value never flashes in between.
      onSuccess: () =>
        notifyManager.schedule(() =>
          setEdits((e) => Object.fromEntries(Object.entries(e).filter(([k, v]) => !Object.is(v, d[k as keyof T]))) as Partial<T>),
        ),
      onSettled: () => {
        saving.current = false;
      },
    };
  };
  return [d, set, sent] as const;
}

export function SaveButton({ pending, dirty = true }: { pending: boolean; dirty?: boolean }) {
  return (
    <Button type="submit" variant="secondary" disabled={pending || !dirty}>
      <SwapLabel labels={["Save", "Saving…"]} active={pending ? 1 : 0} />
    </Button>
  );
}

/** One settings card; with `onSubmit` the card is a <form> so Enter saves it. */
export function FormSection({
  id,
  icon,
  title,
  description,
  badge,
  onSubmit,
  footer,
  children,
  danger,
}: {
  id: string;
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  badge?: ReactNode;
  onSubmit?: () => void;
  footer?: ReactNode;
  children: ReactNode;
  danger?: boolean;
}) {
  const card = (
    <SectionPanel id={id} icon={icon} title={title} description={description} badge={badge} footer={footer} danger={danger}>
      {children}
    </SectionPanel>
  );
  if (!onSubmit) return card;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {card}
    </form>
  );
}

/** Group heading inside a long section. */
export function SubHeading({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <h3 id={id} className="border-t border-white/[0.06] pt-5 text-[13px]/5 font-[590] text-mist">
      {children}
    </h3>
  );
}
