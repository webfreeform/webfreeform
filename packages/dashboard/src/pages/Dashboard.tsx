import { useQuery } from "@tanstack/react-query";
import { BookOpen, Code2, FileText, LifeBuoy, Mail, MessageSquare, Paintbrush, Plus, Send, Wrench } from "lucide-react";
import { Link } from "react-router";
import { FormStatusBadge } from "../components/app/FormStatusBadge";
import { NewsletterCard } from "../components/newsletter/NewsletterCard";
import { EDGE, EdgeList, EdgeRow, GroupHeader, ROW_LINK, RowIcon, RowTile } from "../components/app/List";
import { EmptyState, ErrorCard, PageHeader } from "../components/app/States";
import { Skeleton } from "../components/ui/skeleton";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { usageState } from "../lib/usage";
import { api } from "../lib/api";
import { qk, useEmails, useForms, useMe, usePrefetchForm } from "../lib/queries";
import { DOCS, siteUrl } from "../lib/site";
import { cn, count, fmtNumber, fmtRelative } from "../lib/utils";

const RESOURCES = [
  { label: "Form templates", text: "Copy-paste HTML forms", href: DOCS.htmlForms, icon: FileText },
  { label: "Customization", text: "Subject, redirect and other fields", href: DOCS.reservedFields, icon: Paintbrush },
  { label: "How-to guides", text: "Step by step for each framework", href: DOCS.quickstart, icon: BookOpen },
  { label: "Troubleshooting", text: "Common problems and fixes", href: DOCS.faq, icon: Wrench },
  { label: "API reference", text: "The submit endpoint in detail", href: DOCS.submitApi, icon: Code2 },
  { label: "Contact support", text: "Ask us anything, we reply by email", href: "/contact", icon: LifeBuoy },
];

function greeting(d = new Date()) {
  const h = d.getHours();
  return h < 5 ? "Good evening" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

export default function Dashboard() {
  const prefetch = usePrefetchForm();
  const me = useMe();
  const emails = useEmails();
  const allForms = useForms();
  const dash = useQuery({ queryKey: qk.dashboard, queryFn: api.dashboard });
  // Same order as the Forms page: the owner's drag order, else newest first.
  const forms = dash.data?.forms.slice(0, 5) ?? [];
  const empty = dash.data && dash.data.forms.length === 0;
  const first = me.data?.user.name?.trim().split(/\s+/)[0];
  const limit = me.data?.plan.monthlySubmissions;

  const used = me.data?.usage.submissions ?? 0;
  const u = usageState(used, limit);
  const healthy = u.tone === "success" || u.tone === "info";
  const activeForms = allForms.data?.forms.filter((f) => f.status === "active").length;
  const verified = emails.data?.emails.filter((e) => e.status === "verified").length;

  const bar = limit ? (
    <span className="relative block h-1 w-full overflow-hidden rounded-full bg-white/[0.07]" aria-hidden="true">
      <span className={cn("absolute inset-y-0 left-0 w-full origin-left rounded-full", u.bar)} style={{ transform: `scaleX(${Math.max(u.pct, 1) / 100})` }} />
    </span>
  ) : null;
  const facts = [
    { label: "Spam caught", value: me.data ? fmtNumber(me.data.usage.spam) : "—", note: "this month" },
    { label: "Forms", value: dash.data ? fmtNumber(dash.data.stats.forms) : "—", note: activeForms !== undefined ? `${fmtNumber(activeForms)} active` : "" },
    { label: "Linked emails", value: emails.data ? fmtNumber(emails.data.emails.length) : "—", note: verified !== undefined ? `${fmtNumber(verified)} verified` : "" },
  ];
  /* Overview cards (owner picked "four soft cards", 2026-12-13): separate rounded cards, no icons, one number each. */
  const overview = (
    <dl className="mb-12 grid grid-cols-2 gap-3 lg:grid-cols-4">
      {[{ label: "Submissions", value: me.data ? fmtNumber(used) : "—", note: limit ? `of ${fmtNumber(limit)} this month` : "this month", bar: true }, ...facts.map((f) => ({ ...f, bar: false }))].map((f) => (
        <div key={f.label} className="flex min-w-0 flex-col rounded-[12px] border border-white/[0.06] bg-white/[0.02] px-5 py-4">
          <dt className="truncate text-[13px]/5 font-[510] text-fog">{f.label}</dt>
          <dd className="mt-3 text-[28px]/8 font-[590] tracking-[-0.02em] text-paper tabular-nums">{f.value}</dd>
          <dd className="mt-1 flex h-5 min-w-0 items-center text-[13px]/5 text-ash">
            {/* A pill only when the quota needs attention; otherwise quiet text. */}
            {f.bar && !healthy && me.data ? (
              <Badge variant={u.tone} dot>
                {u.label}
              </Badge>
            ) : (
              <span className="truncate">{f.note}</span>
            )}
          </dd>
          {f.bar && bar && <dd className="mt-3">{bar}</dd>}
        </div>
      ))}
    </dl>
  );

  return (
    <>
      <PageHeader
        title="Dashboard"
        actions={
          // Always rendered (final state on first paint, no pop-in when data lands).
          <Button asChild variant="secondary" size="xs">
            <Link to="/forms?new=1" aria-label="New form">
              <Plus aria-hidden="true" /> <span className="max-sm:hidden">New form</span>
            </Link>
          </Button>
        }
      />

      <p className="mb-6 text-[22px]/7 font-[590] tracking-[-0.018em] text-paper">
        {greeting()}
        {first ? `, ${first}` : ""}
      </p>

      {overview}

      <section aria-labelledby="your-forms" className="mb-10">
        <GroupHeader
          id="your-forms"
          action={
            !empty && (
              <Link to="/forms" className="text-[13px] text-fog transition-colors duration-150 hover:text-paper">
                View all forms
              </Link>
            )
          }
        >
          Your forms
        </GroupHeader>
        {dash.isLoading ? (
          <EdgeList label="Loading your forms">
            {[62, 48, 55].map((w) => (
              <EdgeRow key={w}>
                <RowIcon>
                  <FileText />
                </RowIcon>
                <Skeleton className="h-3.5" style={{ width: `${w}%` }} />
              </EdgeRow>
            ))}
          </EdgeList>
        ) : dash.isError ? (
          <ErrorCard error={dash.error} retry={() => dash.refetch()} />
        ) : empty ? (
          <EmptyState
            icon={<FileText />}
            title="Create your first form"
            cards={[
              { icon: <Mail />, title: "Contact form", meta: "Name, email, message" },
              { icon: <Send />, title: "Newsletter signup", meta: "One email field" },
              { icon: <MessageSquare />, title: "Feedback form", meta: "Rating and comment" },
            ]}
            action={
              <Button asChild size="pillLg">
                <Link to="/forms?new=1">
                  <Plus aria-hidden="true" /> New form
                </Link>
              </Button>
            }
            secondaryAction={
              <Button asChild size="pillLg" variant="secondary">
                <a href={siteUrl(DOCS.quickstart)}>Read the quickstart</a>
              </Button>
            }
          >
            Each form gets an access key. Paste it into your site and every submission lands in your inbox.
          </EmptyState>
        ) : (
          <EdgeList label="Your forms">
            {forms.map((f) => (
              <EdgeRow key={f.id}>
                <RowIcon>
                  <FileText />
                </RowIcon>
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <Link
                    dir="auto"
                    title={f.name}
                    to={`/forms/${f.id}/setup`}
                    onPointerEnter={() => prefetch(f.id)}
                    onFocus={() => prefetch(f.id)}
                    className={cn(ROW_LINK, "min-w-0 truncate text-start text-sm/5 font-[510] text-bone transition-colors duration-150 group-hover/row:text-paper")}
                  >
                    {f.name}
                  </Link>
                  {f.status !== "active" && <FormStatusBadge status={f.status} />}
                </span>
                <span className="hidden w-28 shrink-0 text-right text-[13px]/5 text-fog tabular-nums md:block" title="Last submission">
                  {f.lastSubmissionAt ? (
                    <>
                      <span className="sr-only">Last submission </span>
                      {fmtRelative(f.lastSubmissionAt)}
                    </>
                  ) : null}
                </span>
                <span className={cn("min-w-32 shrink-0 text-right text-[13px]/5 whitespace-nowrap tabular-nums", f.submissionCount > 0 ? "text-mist" : "text-ash")}>
                  {f.submissionCount > 0 ? count(f.submissionCount, "submission") : "No submissions yet"}
                </span>
              </EdgeRow>
            ))}
          </EdgeList>
        )}
      </section>

      <section aria-labelledby="resources">
        <GroupHeader id="resources">Resources</GroupHeader>
        <ul className={cn(EDGE, "grid border-t border-white/[0.06] sm:grid-cols-2")}>
          {RESOURCES.map(({ label, text, href, icon: Icon }) => (
            <EdgeRow key={label} className="py-3 sm:even:shadow-[inset_1px_0_0_rgb(255_255_255/0.06)]">
              <RowTile muted>
                <Icon />
              </RowTile>
              <span className="min-w-0 flex-1">
                <a href={siteUrl(href)} className={cn(ROW_LINK, "block truncate text-sm/5 font-[510] text-bone transition-colors duration-150 group-hover/row:text-paper")}>
                  {label}
                </a>
                <span className="block truncate text-[13px]/5 text-fog">{text}</span>
              </span>
            </EdgeRow>
          ))}
        </ul>
      </section>

      {/* At the foot of the page, so it never pushes the forms list down when it appears. */}
      {me.data && <NewsletterCard userId={me.data.user.id} email={me.data.user.email} />}
    </>
  );
}
