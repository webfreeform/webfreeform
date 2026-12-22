import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe, LayoutDashboard, MonitorSmartphone } from "lucide-react";
import { Link } from "react-router";
import { toast } from "sonner";
import { api, errorMessage, type FormSite, type FormSitesData } from "../../lib/api";
import { qk, useMe } from "../../lib/queries";
import { cn, count, fmtAgo, fmtDate, fmtNumber } from "../../lib/utils";
import { canManage } from "../../lib/workspace";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { RowTile } from "./List";
import { SectionPanel } from "./SectionPanel";
import { ErrorCard, LoadingCard } from "./States";

export const useFormSites = (id: string) => useQuery({ queryKey: qk.formSites(id), queryFn: () => api.forms.sites(id), enabled: !!id, staleTime: 15_000 });

/** Sites the owner should look at: a second site using the key, or one the allowed domains turn away. */
export const sitesToCheck = (d: FormSitesData | undefined) => (d?.sites ?? []).filter((s) => s.state !== "ok" && !s.reviewed);

const ICON = { site: Globe, dashboard: LayoutDashboard, test: MonitorSmartphone };
const NAME = { site: null, dashboard: "Dashboard tests", test: null };
const REFUSAL = {
  domain: "it isn't in this form's allowed domains",
  paused: "the form was paused",
  captcha: "the captcha check failed",
};

function detail(s: FormSite) {
  const parts: string[] = [];
  if (s.messages > 0) parts.push(count(s.messages, "message"), `last one ${fmtAgo(s.lastMessageAt)}`);
  if (s.turnedAway > 0) parts.push(`${fmtNumber(s.turnedAway)} turned away`);
  return parts.join(" · ");
}

/** "Where this form is used": the websites that sent something to it, newest first. */
export function FormSites({ formId }: { formId: string }) {
  const qc = useQueryClient();
  const me = useMe();
  const manage = !!me.data && canManage(me.data);
  const q = useFormSites(formId);
  const act = useMutation({
    mutationFn: (v: { host: string; action: "allow" | "review" }) => api.forms.siteAction(formId, v.host, v.action),
    onSuccess: (data, v) => {
      qc.setQueryData(qk.formSites(formId), data);
      if (v.action === "allow") {
        toast.success(`${v.host} can send to this form now`);
        void qc.invalidateQueries({ queryKey: qk.form(formId) });
      }
    },
    onError: (e) => {
      toast.error(errorMessage(e));
      void q.refetch();
    },
  });
  const sites = q.data?.sites ?? [];
  const hint = manage && sites.some((s) => s.state === "new" && !s.reviewed);
  return (
    <SectionPanel
      id="sites"
      icon={<Globe />}
      title="Where this form is used"
      description="Websites that have sent something to this form. A page shows up here after its first submission, because we can't see a form that nobody has sent yet."
    >
      {q.isLoading ? (
        <LoadingCard rows={2} />
      ) : q.isError ? (
        <ErrorCard error={q.error} retry={() => q.refetch()} />
      ) : sites.length === 0 ? (
        <p className="text-sm/5 text-fog">No website has used this form yet.</p>
      ) : (
        <ul className={cn("-mx-5 border-t border-white/[0.06] sm:-mx-6", !hint && "-mb-5 sm:-mb-6")} aria-label="Websites using this form">
          {sites.map((s) => {
            const Icon = ICON[s.kind];
            const check = s.state !== "ok" && !s.reviewed;
            const busy = act.isPending && act.variables?.host === s.host;
            return (
              <li key={s.host} className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-white/[0.06] px-5 py-3 sm:px-6", !hint && "last:border-b-0")}>
                <RowTile muted={s.kind !== "site" || s.messages === 0}>
                  <Icon />
                </RowTile>
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0 text-sm/5 font-[510] text-bone [overflow-wrap:anywhere]">{NAME[s.kind] ?? s.host}</span>
                    {s.kind === "test" && <Badge>Local test</Badge>}
                    {s.state === "new" && (
                      <Badge variant="warning" dot>
                        New site
                      </Badge>
                    )}
                    {s.state === "blocked" && (
                      <Badge variant={check ? "danger" : "neutral"} dot>
                        Not allowed
                      </Badge>
                    )}
                  </p>
                  <p className="text-[13px]/5 text-fog" title={`First seen ${fmtDate(s.firstAt)}`}>
                    {detail(s)}
                  </p>
                  {s.refusal && s.state !== "blocked" && <p className="text-[13px]/5 text-soft-amber">Its last submission was turned away: {REFUSAL[s.refusal]}.</p>}
                </div>
                {manage && (s.state === "blocked" || check) && (
                  <div className="flex gap-2 max-sm:w-full max-sm:pl-11">
                    {s.state === "blocked" && (
                      <Button variant="secondary" size="xs" className="max-md:h-11 max-md:px-3" disabled={busy} onClick={() => act.mutate({ host: s.host, action: "allow" })} aria-label={`Allow ${s.host}`}>
                        Allow
                      </Button>
                    )}
                    {check && (
                      <Button
                        variant={s.state === "new" ? "secondary" : "ghost"}
                        size="xs"
                        className="max-md:h-11 max-md:px-3"
                        disabled={busy}
                        onClick={() => act.mutate({ host: s.host, action: "review" })}
                        aria-label={s.state === "new" ? `${s.host} is mine` : `Ignore ${s.host}`}
                      >
                        {s.state === "new" ? "It's mine" : "Ignore"}
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {hint && (
        <p className="text-[13px]/5 text-fog">
          Not your site? Add your own domains under{" "}
          <Link to={`/forms/${formId}/settings#domains`} className="text-mist underline underline-offset-2 hover:text-paper">
            Allowed domains
          </Link>
          , and every other site is turned away.
        </p>
      )}
    </SectionPanel>
  );
}
