import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MailX } from "lucide-react";
import { toast } from "sonner";
import { EdgeList, EdgeRow, RowIcon } from "../../components/app/List";
import { SectionCard, ToggleRow } from "../../components/app/Status";
import { ErrorCard, LoadingCard } from "../../components/app/States";
import { Badge } from "../../components/ui/badge";
import { Skeleton } from "../../components/ui/skeleton";
import { Switch } from "../../components/ui/switch";
import { api, errorMessage, type Preferences as Prefs, type SuppressionEntry } from "../../lib/api";
import { qk, useForms, useMe } from "../../lib/queries";
import { fmtDate } from "../../lib/utils";
import { canManage } from "../../lib/workspace";

export default function Preferences() {
  const me = useMe();
  const prefs = useQuery({ queryKey: qk.preferences, queryFn: api.preferences.get, staleTime: 60_000 });
  const qc = useQueryClient();
  const show = (patch: Partial<Prefs>) =>
    qc.setQueryData<{ preferences: Prefs }>(qk.preferences, (old) => old && { ...old, preferences: { ...old.preferences, ...patch } });
  const save = useMutation({
    mutationFn: (patch: Partial<Prefs>) => api.preferences.update(patch),
    // Optimistic: the switch moves at once and goes back if the save fails. Only that switch, because the other one
    // may be saving at the same time.
    onMutate: async (patch) => {
      await qc.cancelQueries({ queryKey: qk.preferences });
      show(patch);
    },
    onError: (e, patch) => {
      show(Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, !v])));
      toast.error(errorMessage(e));
    },
  });

  if (me.isLoading || prefs.isLoading) return <LoadingCard />;
  if (me.isError || !me.data) return <ErrorCard error={me.error} retry={() => me.refetch()} />;
  if (prefs.isError || !prefs.data) return <ErrorCard error={prefs.error} retry={() => prefs.refetch()} />;
  const p = prefs.data.preferences;

  return (
    <>
      <SectionCard
        title="Email preferences"
        description={
          <>
            Account emails we send to <span dir="auto">{me.data.user.email}</span>. Form notifications are set on each form.
          </>
        }
      >
        <ToggleRow
          id="pref-report"
          label="Monthly report"
          description="A short summary of last month: submissions, spam caught and emails sent. It arrives in the first days of the month."
          control={
            <Switch id="pref-report" aria-describedby="pref-report-desc" checked={p.monthlyReport} onCheckedChange={(v) => save.mutate({ monthlyReport: v })} />
          }
        />
        <ToggleRow
          id="pref-alerts"
          label="Usage alerts"
          description="An email when your forms reach 80% and 100% of the monthly submission limit."
          control={<Switch id="pref-alerts" aria-describedby="pref-alerts-desc" checked={p.quotaAlerts} onCheckedChange={(v) => save.mutate({ quotaAlerts: v })} />}
        />
      </SectionCard>
      {canManage(me.data) && <Suppressions />}
    </>
  );
}

const REASON: Record<SuppressionEntry["reason"], { label: string; tone: "neutral" | "danger" | "warning" }> = {
  unsubscribed: { label: "Unsubscribed", tone: "neutral" },
  bounced: { label: "Bounced", tone: "danger" },
  complained: { label: "Marked as spam", tone: "danger" },
  suppressed: { label: "Blocked", tone: "warning" },
  autoresponder_blocked: { label: "Blocked auto-replies", tone: "neutral" },
};

function Suppressions() {
  const list = useQuery({ queryKey: qk.suppressions, queryFn: api.suppressions.list });
  const forms = useForms();
  const formName = (id: string | null) => (id ? (forms.data?.forms.find((f) => f.id === id)?.name ?? "a deleted form") : null);
  const entries = list.data?.entries;
  return (
    <SectionCard
      title="Addresses we don't email"
      description="We stop sending to an address after it unsubscribes, bounces or reports our mail as spam. Visitors who blocked your auto-replies are listed too. To use an address again, remove it from Linked emails and add it back."
    >
      {list.isLoading ? (
        <div className="space-y-2" aria-busy="true">
          <Skeleton className="h-4 w-64 max-w-[80%]" />
          <Skeleton className="h-4 w-48 max-w-[60%]" />
        </div>
      ) : list.isError ? (
        <ErrorCard error={list.error} retry={() => list.refetch()} />
      ) : !entries || entries.length === 0 ? (
        <p className="text-sm/5 text-fog">None. Every address you use can get your mail.</p>
      ) : (
        <EdgeList label="Addresses we don't email">
          {entries.map((e) => {
            const r = REASON[e.reason];
            const form = formName(e.formId);
            return (
              <EdgeRow key={`${e.email}|${e.formId ?? ""}|${e.reason}`} twoLine className="hover:bg-transparent active:bg-transparent">
                <RowIcon>
                  <MailX />
                </RowIcon>
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0 truncate text-sm/5 font-[510] text-bone" dir="auto" title={e.email}>
                      {e.email}
                    </span>
                    <Badge variant={r.tone} dot className="shrink-0">
                      {r.label}
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-[13px]/5 text-fog">
                    {form ? (
                      <>
                        <span dir="auto">{form}</span> ·{" "}
                      </>
                    ) : (
                      "All forms · "
                    )}
                    since {fmtDate(e.since, false)}
                  </p>
                </div>
              </EdgeRow>
            );
          })}
        </EdgeList>
      )}
    </SectionCard>
  );
}
