import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";
import { api, errorMessage, type BillingState, type MeData } from "../../lib/api";
import { qk } from "../../lib/queries";
import { cn, fmtDate } from "../../lib/utils";
import { ConfirmDialog } from "../app/ConfirmDialog";
import { ErrorCard, LoadingCard } from "../app/States";
import { ComingSoon, SectionCard } from "../app/Status";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SoonList } from "../ui/card";

type Plan = "pro" | "agency";
type Interval = "month" | "year";

const PLAN_INFO: Record<Plan, { name: string; text: string }> = {
  pro: { name: "Pro", text: "20,000 submissions a month, 5 recipients per form, 1 year of history" },
  agency: { name: "Agency", text: "50,000 submissions a month, 20 recipients per form, a team of 20" },
};

const usd = (cents: number) => `$${cents % 100 === 0 ? cents / 100 : (cents / 100).toFixed(2)}`;
const priceOf = (b: BillingState, plan: Plan, interval: Interval) => b.prices.find((p) => p.plan === plan && p.interval === interval)?.cents ?? 0;

/**
 * Pro and Agency through Dodo Payments. Upgrading opens Dodo's checkout; switching a running plan is done in place
 * (prorated, charged now). Card, invoices and cancellation also live in Dodo's customer portal.
 */
export function PlansCard({ me }: { me: MeData }) {
  const qc = useQueryClient();
  const isOwner = me.workspace.role === "owner" && me.workspace.ownerId === me.user.id;
  const billing = useQuery({ queryKey: qk.billing, queryFn: api.billing.get, enabled: isOwner });
  const sub = billing.data?.subscription ?? null;
  const paying = !!sub && (sub.status === "active" || sub.status === "past_due");
  const [picked, setInterval] = useState<Interval | null>(null);
  const interval = picked ?? (paying ? sub.interval : "month");
  const [confirm, setConfirm] = useState<{ plan: Plan; interval: Interval } | null>(null);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: qk.billing });
    qc.invalidateQueries({ queryKey: qk.me });
  };

  // Back from Dodo's checkout: apply the new subscription now instead of waiting for the webhook.
  const [params, setParams] = useSearchParams();
  const synced = useRef(false);
  useEffect(() => {
    if (synced.current || params.get("checkout") !== "done") return;
    synced.current = true;
    const id = params.get("subscription_id");
    const status = params.get("status");
    setParams({}, { replace: true });
    if (status && status !== "active" && status !== "succeeded") {
      toast.error("The payment didn't go through, so your plan hasn't changed.");
      return;
    }
    if (!id) return refresh();
    api.billing
      .sync(id)
      .then((r) => {
        if (r.subscription && (r.subscription.status === "active" || r.subscription.status === "past_due")) {
          toast.success(`You're on ${PLAN_INFO[r.subscription.plan].name} now. Thank you!`);
        } else toast.message("Payment received. Your plan will update in a moment.");
      })
      .catch(() => toast.message("Payment received. Your plan will update in a moment."))
      .finally(refresh);
  }, [params]); // eslint-disable-line react-hooks/exhaustive-deps

  const buy = useMutation({
    mutationFn: (v: { plan: Plan; interval: Interval }) => api.billing.checkout(v.plan, v.interval),
    onSuccess: (r, v) => {
      if (r.url) {
        window.location.assign(r.url);
        return;
      }
      setConfirm(null);
      toast.success(`Switched to ${PLAN_INFO[v.plan].name}, billed ${v.interval === "year" ? "yearly" : "monthly"}.`);
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const portal = useMutation({
    mutationFn: () => api.billing.portal(),
    onSuccess: (r) => window.location.assign(r.url),
    onError: (e) => toast.error(errorMessage(e)),
  });
  const renewal = useMutation({
    mutationFn: (keepGoing: boolean) => api.billing.renewal(keepGoing),
    onSuccess: (_r, keepGoing) => {
      toast.success(keepGoing ? "Your plan will renew as normal." : "Your plan is cancelled. It stays on until the end of the period you paid for.");
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (!isOwner) {
    return (
      <SectionCard title="Plans and invoices" description="Only the workspace owner can change the plan or see invoices.">
        <p className="text-[13px]/5 text-fog">Ask the owner of this workspace if you need more submissions.</p>
      </SectionCard>
    );
  }
  if (billing.isLoading) return <LoadingCard rows={2} />;
  if (billing.isError || !billing.data) return <ErrorCard error={billing.error} retry={() => billing.refetch()} />;
  const b = billing.data;

  if (!b.available) {
    return (
      <SectionCard title="Plans and invoices" badge={<ComingSoon />}>
        <SoonList
          label="Paid plans coming soon"
          items={[
            { name: "Pro", text: `${usd(priceOf(b, "pro", "month"))} a month or ${usd(priceOf(b, "pro", "year"))} a year. ${PLAN_INFO.pro.text}.` },
            { name: "Agency", text: `${usd(priceOf(b, "agency", "month"))} a month or ${usd(priceOf(b, "agency", "year"))} a year. ${PLAN_INFO.agency.text}.` },
            { name: "Invoices", text: "Download an invoice for every payment." },
          ]}
        />
      </SectionCard>
    );
  }

  const yearlySaving = Math.round((1 - priceOf(b, "pro", "year") / (priceOf(b, "pro", "month") * 12)) * 100);
  const endDate = sub?.currentPeriodEnd ? fmtDate(sub.currentPeriodEnd, false) : null;

  return (
    <SectionCard
      title="Plans and invoices"
      description="Paid plans raise your limits. Every feature is on every plan. Cancel at any time."
      badge={b.mode === "test" ? <Badge variant="warning">Test mode</Badge> : undefined}
      footer={
        sub ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => portal.mutate()} disabled={portal.isPending}>
              {portal.isPending ? "Opening…" : "Invoices and card"}
            </Button>
            {paying && !sub.cancelAtPeriodEnd && (
              <ConfirmDialog
                trigger={
                  <Button variant="ghost" size="sm">
                    Cancel plan
                  </Button>
                }
                title="Cancel your plan?"
                description={`You keep ${PLAN_INFO[sub.plan].name} until ${endDate ?? "the end of the period you paid for"}, then the account moves to Free. Nothing is deleted, but limits drop to Free's.`}
                confirmLabel="Cancel plan"
                pending={renewal.isPending}
                onConfirm={() => renewal.mutateAsync(false)}
              />
            )}
          </div>
        ) : undefined
      }
    >
      {b.mode === "test" && (
        <p className="mb-4 rounded-[10px] border border-white/[0.06] bg-white/[0.02] px-3.5 py-2.5 text-[13px]/5 text-fog">
          Test mode: pay with Dodo's test card 4242 4242 4242 4242, any future date and any CVC. No real money moves.
        </p>
      )}

      {sub && paying && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 text-[13px]/5">
          <p className="text-mist">
            <span className="font-[510] text-paper">{PLAN_INFO[sub.plan].name}</span>, billed {sub.interval === "year" ? "yearly" : "monthly"}.{" "}
            {sub.cancelAtPeriodEnd ? `Ends on ${endDate ?? "the end of this period"}.` : endDate ? `Renews on ${endDate}.` : ""}
          </p>
          {sub.cancelAtPeriodEnd && (
            <Button variant="secondary" size="sm" onClick={() => renewal.mutate(true)} disabled={renewal.isPending}>
              Keep my plan
            </Button>
          )}
        </div>
      )}
      {sub?.status === "past_due" && (
        <p className="mb-4 text-[13px]/5 text-soft-amber">Your last payment didn't go through. Update your card under Invoices and card to keep your plan.</p>
      )}

      <div role="radiogroup" aria-label="Billing period" className="mb-3 inline-flex rounded-full border border-white/[0.08] p-0.5">
        {(
          [
            ["month", "Monthly"],
            ["year", `Yearly · save ${yearlySaving}%`],
          ] as const
        ).map(([v, label]) => (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={interval === v}
            onClick={() => setInterval(v)}
            className={cn(
              "inline-flex h-7 items-center rounded-full px-3 text-[12.5px] font-[510] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-soft-lime pointer-coarse:h-10",
              interval === v ? "bg-white/[0.08] text-paper" : "text-fog hover:text-paper",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      <ul className="border-t border-white/[0.06]">
        {(["pro", "agency"] as const).map((plan) => {
          const cents = priceOf(b, plan, interval);
          const current = paying && sub.plan === plan && sub.interval === interval;
          const label = current ? "Current plan" : paying ? "Switch" : `Upgrade to ${PLAN_INFO[plan].name}`;
          return (
            <li key={plan} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-white/[0.06] py-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm/5 font-[510] text-paper">
                  {PLAN_INFO[plan].name}{" "}
                  <span className="font-normal text-fog tabular-nums">
                    {usd(cents)} / {interval === "year" ? "year" : "month"}
                  </span>
                </p>
                <p className="text-[13px]/5 text-fog">{PLAN_INFO[plan].text}</p>
              </div>
              <Button
                size="sm"
                variant={!paying && plan === "pro" ? "default" : "secondary"}
                disabled={current || buy.isPending}
                onClick={() => (paying ? setConfirm({ plan, interval }) : buy.mutate({ plan, interval }))}
              >
                {buy.isPending && buy.variables?.plan === plan && !paying ? "Opening checkout…" : label}
              </Button>
            </li>
          );
        })}
      </ul>
      <p className="mt-3 text-[12.5px]/5 text-ash">Prices in US dollars. Sales tax or VAT is added at checkout where it applies. Payments are handled by Dodo Payments.</p>

      <ConfirmDialog
        open={!!confirm}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={confirm ? `Switch to ${PLAN_INFO[confirm.plan].name}, billed ${confirm.interval === "year" ? "yearly" : "monthly"}?` : ""}
        description="The change applies now. You're charged the difference for the rest of this period, or it's credited if the new plan costs less."
        confirmLabel="Switch plan"
        pending={buy.isPending}
        onConfirm={() => (confirm ? buy.mutateAsync(confirm).then(() => undefined) : undefined)}
      />
    </SectionCard>
  );
}
