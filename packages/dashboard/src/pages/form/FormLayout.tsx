import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ExternalLink, Menu } from "lucide-react";
import { Suspense, useEffect } from "react";
import { Link, Outlet, useLocation, useOutletContext, useParams } from "react-router";
import { FormStatusBadge } from "../../components/app/FormStatusBadge";
import { sitesToCheck, useFormSites } from "../../components/app/FormSites";
import { FORM_SECTIONS, TabNav } from "../../components/app/PillNav";
import { useShell } from "../../components/app/shell";
import { ErrorCard, LoadingCard, UsageChip } from "../../components/app/States";
import { Button } from "../../components/ui/button";
import { ApiError, type FormDetail } from "../../lib/api";
import { preloadFormTabs, submissionsQuery, useForm, useFormSummary, useMe } from "../../lib/queries";
import { canManage } from "../../lib/workspace";
import NotFound from "../NotFound";

/** The form loaded by FormLayout, for the section pages. */
export const useFormOutlet = () => useOutletContext<{ form: FormDetail }>().form;

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const BANNER = "content-col mb-6 rounded-[8px] bg-soft-amber/[0.06] px-4 py-3 text-sm/5 text-soft-amber shadow-[inset_0_0_0_1px_rgb(227_201_149/0.2)]";

export default function FormLayout() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const shell = useShell();
  const { hash, pathname } = useLocation();
  const q = useForm(id);
  const me = useMe();
  // Members read forms and submissions only: Settings and Integrations are admin pages (the server refuses them).
  const readOnly = !!me.data && !canManage(me.data);
  const toCheck = sitesToCheck(useFormSites(id).data);
  const adminTab = /\/(settings|integrations)\/?$/.test(pathname);
  // The forms list is usually cached (sidebar), so the title, status and pills render at once (no "Form" flash).
  const summary = useFormSummary(id);

  // Load the tab code and the inbox in parallel with the form detail instead of after it (motion audit P1-6).
  useEffect(() => {
    if (!id) return;
    preloadFormTabs();
    void qc.prefetchInfiniteQuery(submissionsQuery(id, "inbox"));
  }, [id, qc]);

  // Deep links such as /forms/:id/settings#danger: the section renders after the lazy tab loads, so wait for it
  // (up to ~2s) and then scroll it into view and move focus to its heading.
  const ready = !!q.data;
  useEffect(() => {
    const target = hash.slice(1);
    if (!target || !ready) return;
    let tries = 0;
    let raf = 0;
    const find = () => {
      const el = document.getElementById(target);
      if (el) {
        const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        el.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
        const heading = el.querySelector<HTMLElement>("h2, h3");
        if (heading) {
          heading.tabIndex = -1;
          heading.style.outline = "none";
          heading.focus({ preventScroll: true });
        }
      } else if (tries++ < 120) raf = requestAnimationFrame(find);
    };
    raf = requestAnimationFrame(find);
    return () => cancelAnimationFrame(raf);
  }, [hash, ready, id]);

  const form = q.data?.form;
  const name = form?.name ?? summary?.name ?? "";
  const status = form?.status ?? summary?.status;
  const website = form?.website ?? summary?.website ?? null;
  useEffect(() => {
    if (name) document.title = `${name} · WebfreeForm`;
  }, [name]);

  if (q.error instanceof ApiError && q.error.status === 404) return <NotFound />;
  const items = FORM_SECTIONS.filter((t) => !readOnly || (t.to !== "settings" && t.to !== "integrations")).map((t) => ({
    to: `/forms/${id}/${t.to}`,
    label: t.label,
    icon: t.icon,
  }));
  const subtitle = website ? host(website) : "Code, settings and submissions for this form";

  return (
    <>
      <header className="bleed mb-6 border-b border-white/[0.06] px-gutter pt-[env(safe-area-inset-top)]">
        <div className="flex items-start gap-2 pt-4 pb-3 sm:gap-3 sm:pt-5">
          <Button variant="ghost" size="iconSm" className="-ml-3.5 size-11 shrink-0 pointer-coarse:size-11 lg:hidden" aria-label="Open menu" onClick={shell.openDrawer}>
            <Menu aria-hidden="true" />
          </Button>
          <Button asChild variant="secondary" size="iconSm" className="mt-1 shrink-0 max-lg:mt-1.5">
            <Link to="/forms" aria-label="Back to forms">
              <ArrowLeft aria-hidden="true" />
            </Link>
          </Button>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <h1 dir="auto" title={name} className="min-w-0 truncate text-start text-[19px]/7 font-[590] tracking-[-0.016em] text-paper">
                {name || "\u00a0"}
              </h1>
              {status && status !== "active" && <FormStatusBadge status={status} />}
            </div>
            {website ? (
              <a
                href={website}
                target="_blank"
                rel="noopener noreferrer"
                title={website}
                className="group inline-flex max-w-full items-center gap-1 rounded-[4px] text-[13px]/5 text-fog transition-colors duration-150 hover:text-paper focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-soft-lime"
              >
                <span className="truncate">{subtitle}</span>
                <ExternalLink className="size-3 shrink-0 opacity-70 group-hover:opacity-100" aria-hidden="true" />
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            ) : (
              <p className="truncate text-[13px]/5 text-fog">{subtitle}</p>
            )}
          </div>
          <div className="mt-1.5 hidden shrink-0 sm:block">
            <UsageChip />
          </div>
        </div>
        <TabNav label="Form sections" items={items} className="-mb-px" />
      </header>
      {q.isLoading ? (
        <LoadingCard rows={4} />
      ) : q.isError ? (
        <ErrorCard error={q.error} retry={() => q.refetch()} />
      ) : form ? (
        <>
          {form.status === "paused" && (
            <p className={BANNER} role="status">
              This form is paused and rejects new submissions. Resume it in Settings → General.
            </p>
          )}
          {!form.recipients.some((r) => r.status === "verified") && (
            <p className={BANNER} role="status">
              No verified recipient: submissions are stored but nobody is emailed. Pick one in Settings → Recipients.
            </p>
          )}
          {!readOnly && toCheck.length > 0 && !pathname.endsWith("/setup") && (
            <p className={BANNER} role="status">
              {toCheck[0]!.state === "new" ? "A new website is using this form" : "A website that isn't allowed is trying to use this form"}:{" "}
              <span className="[overflow-wrap:anywhere]">{toCheck[0]!.host}</span>
              {toCheck.length > 1 && ` and ${toCheck.length - 1} more`}.{" "}
              <Link to={`/forms/${id}/setup#sites`} className="underline underline-offset-2 hover:text-paper">
                Check it
              </Link>
            </p>
          )}
          {readOnly && adminTab ? (
            <p className={BANNER} role="status">
              Only the workspace owner and admins can change this form&apos;s settings and integrations. You can read its setup and
              submissions.
            </p>
          ) : (
            // Keyed by form: every tab starts clean on the next form instead of carrying over what was typed or chosen here.
            <Suspense key={id} fallback={<LoadingCard />}>
              <Outlet context={{ form }} />
            </Suspense>
          )}
        </>
      ) : null}
    </>
  );
}
