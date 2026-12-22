import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  CircleDot,
  Code2,
  Columns3,
  Download,
  Eye,
  Inbox,
  ListFilter,
  Mail,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Attachments } from "../../components/app/Attachments";
import { CopyButton } from "../../components/app/CopyButton";
import { EDGE, ROW_LINK } from "../../components/app/List";
import { useShell } from "../../components/app/shell";
import { EmptyState, ErrorCard } from "../../components/app/States";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { Input } from "../../components/ui/input";
import { Skeleton } from "../../components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "../../components/ui/tabs";
import { ApiError, api, currentWorkspaceId, errorMessage, type FormDetail, type InboxShow, type SubmissionDetail, type SubmissionListItem } from "../../lib/api";
import { mapCachedSubmissions, qk, submissionsQuery, type SubmissionPages, type SubmissionView } from "../../lib/queries";
import { DOCS, siteUrl } from "../../lib/site";
import { cn, fmtDate, fmtNumber, fmtRelative, isTyping, safeHttpUrl } from "../../lib/utils";
import { useFormOutlet } from "./FormLayout";
import { EditFieldsForm, LeadSection, NotesSection, SourceRows } from "./inbox/DetailSections";
import { activeFilterCount, EMPTY_FILTERS, FilterBar, toServerFilters, type FilterState } from "./inbox/FilterBar";
import { InsightsCard } from "./inbox/InsightsCard";
import { fmtDay, isOverdue, LeadPill, useInboxAccess } from "./inbox/shared";

const MAX_DEFAULT_COLS = 4;
/** Fields people expect first; then the rest by how many loaded submissions actually fill them. */
const PRIORITY = ["name", "email", "subject", "message", "phone"];

/** Column visibility per form, remembered in localStorage. null = not chosen yet (use defaults). */
function useColumnPrefs(formId: string) {
  const key = `wff.cols.${formId}`;
  const [hidden, setHidden] = useState<string[] | null>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as string[]) : null;
    } catch {
      return null;
    }
  });
  const save = (cols: string[] | null) => {
    setHidden(cols);
    try {
      if (cols) localStorage.setItem(key, JSON.stringify(cols));
      else localStorage.removeItem(key);
    } catch {
      /* private mode: remembered until the page closes */
    }
  };
  return [hidden, save] as const;
}

/**
 * Rank field names so one unusually wide submission can't decide the default columns for everyone
 * (shift audit P1-5): priority names first, then by fill count, then first-seen order.
 */
function rankColumns(items: SubmissionListItem[]) {
  const fill = new Map<string, number>();
  const order = new Map<string, number>();
  for (const s of items)
    for (const [k, v] of s.fields) {
      if (!order.has(k)) order.set(k, order.size);
      if (v.trim()) fill.set(k, (fill.get(k) ?? 0) + 1);
    }
  const prio = (k: string) => {
    const i = PRIORITY.indexOf(k.toLowerCase());
    return i === -1 ? PRIORITY.length : i;
  };
  return [...order.keys()].sort((a, b) => prio(a) - prio(b) || (fill.get(b) ?? 0) - (fill.get(a) ?? 0) || order.get(a)! - order.get(b)!);
}

function useMedia(query: string) {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(query);
      m.addEventListener("change", cb);
      return () => m.removeEventListener("change", cb);
    },
    () => window.matchMedia(query).matches,
    () => true,
  );
}
/** Render either the card list or the table, not both (halves the work per update). */
const useIsDesktop = () => useMedia("(min-width: 768px)");
/** Wide enough to show the list and the open submission side by side. */
const useIsSplit = () => useMedia("(min-width: 1024px)");

/** The open submission lives in the URL (?s=<id>), so it can be linked and the browser Back button closes it. */
const PARAM = "s";
/** W1-E: ?action=spam from a notification's "Mark as spam" link. Only gets the button ready; never acts by itself. */
const EMAIL_ACTION = "action";

const rowLabel = (s: SubmissionListItem) => s.senderName || s.email || s.preview || "Empty submission";

/** Plain words for the stored spam reason (src/server/spam.ts). Unknown reasons are shown as stored. */
const SPAM_REASONS: Record<string, string> = {
  manual: "Marked by you",
  name_link: "Link in a name",
  script_mix: "Mixed alphabets",
  all_caps: "All capitals",
  repeated_chars: "Repeated letters",
  too_fast: "Sent too fast",
  "rate:ip_daily": "Too many from one address",
  "rule:duplicate": "Duplicate",
};
const RULE_LABELS: Record<string, string> = { word: "Blocked word", email: "Blocked email", domain: "Blocked domain", country: "Blocked country" };
function spamReasonLabel(reason: string): string {
  const [kind, ...rest] = reason.split(":");
  const detail = rest.join(":");
  if (kind === "links") return `${detail} links`;
  if (kind === "keyword") return `Spam word “${detail}”`;
  if (kind === "blocked_domain") return `Blocked domain ${detail}`;
  // Per-form spam rules (W1-B): rule:<kind>:<entry> and ai:<the model's short reason>.
  if (kind === "rule" && rest[0] !== "duplicate") {
    const entry = rest.slice(1).join(":");
    const name = RULE_LABELS[rest[0] ?? ""];
    if (name) return entry ? `${name} ${rest[0] === "word" ? `“${entry}”` : entry}` : name;
  }
  if (kind === "ai") return detail ? `AI check: ${detail}` : "AI check";
  return SPAM_REASONS[reason] ?? reason;
}

/** The ids and fields query parameters are capped by the server (3,100 and 4,000 characters). */
const MAX_EXPORT_IDS = 100;

/**
 * Download a CSV through fetch (not a plain link), so a refusal such as the hourly export limit shows as a toast
 * instead of a downloaded error file, and the selected workspace header goes along.
 */
async function downloadCsv(url: string) {
  const headers: Record<string, string> = { "X-Requested-With": "fetch" };
  const workspace = currentWorkspaceId();
  if (workspace) headers["X-Workspace-Id"] = workspace;
  const res = await fetch(url, { headers, credentials: "same-origin" });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new ApiError(res.status, body?.error ?? "Could not export. Please try again.");
  }
  const blob = await res.blob();
  const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "submissions.csv";
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

/** A list row as a detail, so the sheet opens with content (the full detail replaces it a moment later). */
const rowAsDetail = (s: SubmissionListItem): SubmissionDetail => ({
  id: s.id,
  createdAt: s.createdAt,
  isSpam: s.isSpam,
  spamReason: s.spamReason,
  email: s.email,
  senderName: s.senderName,
  subject: s.subject,
  siteUrl: null,
  userAgent: null,
  country: null,
  ipAddress: null,
  fields: s.fields,
  attachments: [],
  isStarred: s.isStarred,
  archivedAt: s.archivedAt,
  leadStatus: s.leadStatus,
  assigneeUserId: s.assigneeUserId,
  followUpAt: s.followUpAt,
  editedAt: null,
  source: null,
  notes: [],
});

type FlagPatch = { starred?: boolean; archived?: boolean; read?: boolean };

function findCachedRow(qc: ReturnType<typeof useQueryClient>, formId: string, id: string) {
  for (const [, d] of qc.getQueriesData<SubmissionPages>({ queryKey: qk.submissions(formId) }))
    for (const p of d?.pages ?? []) {
      const hit = p.items.find((i) => i.id === id);
      if (hit) return hit;
    }
  return undefined;
}

const detailQuery = (formId: string, id: string) => ({
  queryKey: qk.submission(formId, id),
  queryFn: () => api.submissions.get(formId, id), // the server marks it read
  staleTime: 30_000,
});

export default function SubmissionsTab() {
  const form = useFormOutlet();
  const qc = useQueryClient();
  const desktop = useIsDesktop();
  const split = useIsSplit();
  const [params, setParams] = useSearchParams();
  const openId = params.get(PARAM);
  const prev0 = useRef(openId);
  prev0.current = openId;
  const setOpenId = useCallback(
    (id: string | null) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (id) next.set(PARAM, id);
          else next.delete(PARAM);
          // The email's "Mark as spam" link adds action=spam for the submission it opens; drop it on any change.
          next.delete(EMAIL_ACTION);
          return next;
        },
        // Opening from the list adds a history entry (Back closes it); switching or closing replaces it.
        { replace: id === null || prev0.current !== null },
      ),
    [setParams],
  );
  const [view, setView] = useState<SubmissionView>("inbox");
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  /** Inline delete confirm in the action bar: the current selection, or one row's id. */
  const [confirm, setConfirm] = useState<"selection" | string | null>(null);
  const [hidden, setHidden] = useColumnPrefs(form.id);
  const [colFilter, setColFilter] = useState("");
  const [exportOpen, setExportOpen] = useState(false);
  const access = useInboxAccess();
  /** W1-C: All / Unread / Starred / Archived inside the Inbox, plus the filter bar. */
  const [show, setShow] = useState<InboxShow>("all");
  const [filterState, setFilterState] = useState<FilterState>(EMPTY_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterCount = activeFilterCount(filterState);
  const filters = useMemo(
    () => ({ ...(view === "inbox" && show !== "all" ? { show } : {}), ...toServerFilters(filterState) }),
    [view, show, filterState],
  );
  const filtering = q !== "" || filterCount > 0 || (view === "inbox" && show !== "all");

  const list = useInfiniteQuery(submissionsQuery(form.id, view, q, filters));
  const items = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const lastPage = list.data?.pages[list.data.pages.length - 1];
  const stale = list.isPlaceholderData;

  // The form's spam counter can drift from what is stored (see the Spam-count note in the report). When the spam
  // list fits in one page, count what is actually there; this also makes the Spam tab open from cache.
  const spamList = useInfiniteQuery({ ...submissionsQuery(form.id, "spam"), enabled: form.spamCount > 0 });
  const spamCount = spamList.data && !spamList.hasNextPage ? spamList.data.pages.reduce((n, p) => n + p.items.length, 0) : form.spamCount;

  const allCols = useMemo(() => rankColumns(items), [items]);
  const colsNow = hidden ? allCols.filter((c) => !hidden.includes(c)) : allCols.slice(0, MAX_DEFAULT_COLS);
  const colsKey = colsNow.join("\u0000");
  // Same columns -> same array, so a cache update (e.g. one row marked read) doesn't re-render every row.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const visibleCols = useMemo(() => colsNow, [colsKey]);
  const toggleCol = (c: string, on: boolean) => {
    const currentHidden = hidden ?? allCols.slice(MAX_DEFAULT_COLS);
    setHidden(on ? currentHidden.filter((x) => x !== c) : [...currentHidden, c]);
  };

  const resetSel = useCallback(() => setSelected(new Set()), []);
  const refresh = useCallback(() => {
    qc.invalidateQueries({ queryKey: qk.submissions(form.id) });
    qc.invalidateQueries({ queryKey: qk.form(form.id) });
    qc.invalidateQueries({ queryKey: qk.forms });
    qc.invalidateQueries({ queryKey: qk.dashboard });
    qc.invalidateQueries({ queryKey: qk.me });
  }, [qc, form.id]);

  /** Rows leave the list at once; restored if the server says no. */
  const removeOptimistically = async (ids: string[]) => {
    await qc.cancelQueries({ queryKey: qk.submissions(form.id) });
    const snapshot = qc.getQueriesData<SubmissionPages>({ queryKey: qk.submissions(form.id) });
    const gone = new Set(ids);
    mapCachedSubmissions(qc, form.id, (xs) => xs.filter((x) => !gone.has(x.id)));
    setSelected((prev) => {
      if (![...gone].some((id) => prev.has(id))) return prev;
      const n = new Set(prev);
      for (const id of gone) n.delete(id);
      return n;
    });
    if (openId && gone.has(openId)) setOpenId(null);
    return { snapshot };
  };
  const restore = (ctx: { snapshot: [readonly unknown[], SubmissionPages | undefined][] } | undefined) =>
    ctx?.snapshot.forEach(([k, d]) => qc.setQueryData(k, d));

  const mark = useMutation({
    mutationFn: ({ ids, spam }: { ids: string[]; spam: boolean }) => api.submissions.markSpam(form.id, ids, spam),
    onMutate: ({ ids }) => removeOptimistically(ids),
    onSuccess: (r, v) => toast.success(`${r.changed} moved to ${v.spam ? "Spam" : "Inbox"}`),
    onError: (e, _v, ctx) => (restore(ctx), toast.error(errorMessage(e))),
    onSettled: refresh,
  });
  /** Star, archive and read. Rows that leave the current view leave at once; others update in place. */
  const flag = useMutation({
    mutationFn: ({ ids, patch }: { ids: string[]; patch: FlagPatch }) => api.submissions.flags(form.id, ids, patch),
    onMutate: async ({ ids, patch }) => {
      // Unread again: drop the cached detail, so opening it next time asks the server (which marks it read).
      if (patch.read === false) for (const id of ids) qc.removeQueries({ queryKey: qk.submission(form.id, id) });
      const leaves =
        view === "inbox" &&
        ((patch.archived !== undefined && patch.archived !== (show === "archived")) ||
          (patch.starred === false && show === "starred") ||
          (patch.read === true && show === "unread"));
      if (leaves) return removeOptimistically(ids);
      await qc.cancelQueries({ queryKey: qk.submissions(form.id) });
      const snapshot = qc.getQueriesData<SubmissionPages>({ queryKey: qk.submissions(form.id) });
      const hit = new Set(ids);
      mapCachedSubmissions(qc, form.id, (xs) =>
        xs.map((x) => (hit.has(x.id) ? { ...x, isStarred: patch.starred ?? x.isStarred, isRead: patch.read ?? x.isRead } : x)),
      );
      for (const id of ids)
        qc.setQueryData<{ ok: true; submission: SubmissionDetail }>(qk.submission(form.id, id), (d) =>
          d ? { ...d, submission: { ...d.submission, isStarred: patch.starred ?? d.submission.isStarred, archivedAt: patch.archived === undefined ? d.submission.archivedAt : patch.archived ? Date.now() : null } } : d,
        );
      return { snapshot };
    },
    onSuccess: (r, v) => {
      if (v.patch.archived !== undefined) toast.success(`${r.changed} ${v.patch.archived ? "archived" : "moved back to Inbox"}`);
      else if (v.patch.read === false) toast.success(r.changed === 1 ? "Marked as unread" : `${r.changed} marked as unread`);
    },
    onError: (e, _v, ctx) => (restore(ctx), toast.error(errorMessage(e))),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.submissions(form.id) }),
  });
  const del = useMutation({
    mutationFn: (ids: string[]) => api.submissions.remove(form.id, ids),
    onMutate: (ids) => removeOptimistically(ids),
    onSuccess: (r) => toast.success(`${r.deleted} deleted`),
    onError: (e, _v, ctx) => (restore(ctx), toast.error(errorMessage(e))),
    onSettled: refresh,
  });

  // Stable, id-based handlers so memoised rows don't re-render when something else changes.
  const markMutate = mark.mutate;
  const onSelect = useCallback((id: string, on: boolean) => {
    setSelected((prev) => {
      if (prev.has(id) === on) return prev;
      const n = new Set(prev);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });
  }, []);
  const onOpen = useCallback((id: string) => setOpenId(id), [setOpenId]);
  // The server marks it read on fetch; clear the unread dot in the cache now instead of refetching the list.
  // An effect, so a linked ?s=<id> clears it too.
  useEffect(() => {
    if (!openId) return;
    mapCachedSubmissions(qc, form.id, (xs) => (xs.some((x) => x.id === openId && !x.isRead) ? xs.map((x) => (x.id === openId ? { ...x, isRead: true } : x)) : xs));
  }, [qc, form.id, openId, items.length]);
  // Closing puts focus back on the row that was open (the list may have just remounted on small screens).
  const lastOpen = useRef<string | null>(null);
  useEffect(() => {
    if (openId) {
      lastOpen.current = openId;
      return;
    }
    const id = lastOpen.current;
    lastOpen.current = null;
    if (id) requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-open-id="${CSS.escape(id)}"]`)?.focus());
  }, [openId]);
  const closeDetail = useCallback(() => setOpenId(null), [setOpenId]);
  // Pointer-down only (not hover): the detail GET marks the submission read on the server.
  const onPrefetch = useCallback((id: string) => void qc.prefetchQuery(detailQuery(form.id, id)), [qc, form.id]);
  const onMark = useCallback((id: string, spam: boolean) => markMutate({ ids: [id], spam }), [markMutate]);
  const onAskDelete = useCallback((id: string) => setConfirm(id), []);
  const delMutate = del.mutate;
  const onDeleteNow = useCallback((id: string) => delMutate([id]), [delMutate]);
  const flagMutate = flag.mutate;
  const onFlag = useCallback((id: string, patch: FlagPatch) => flagMutate({ ids: [id], patch }), [flagMutate]);

  // Keyboard, while a submission is open: J / K next and previous, S star, E archive or unarchive.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => {
    if (!openId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || document.querySelector("[role=dialog]")) return;
      const list = itemsRef.current;
      const i = list.findIndex((x) => x.id === openId);
      const k = e.key.toLowerCase();
      if (k === "j" || k === "k") {
        const next = list[i + (k === "j" ? 1 : -1)];
        if (next) {
          e.preventDefault();
          setOpenId(next.id);
          requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-open-id="${CSS.escape(next.id)}"]`)?.scrollIntoView({ block: "nearest" }));
        }
      } else if (access.canEdit && (k === "s" || k === "e")) {
        const cur = list[i] ?? (qc.getQueryData(qk.submission(form.id, openId)) as { submission?: SubmissionDetail } | undefined)?.submission;
        if (!cur) return;
        e.preventDefault();
        if (k === "s") onFlag(openId, { starred: !cur.isStarred });
        else if (!cur.isSpam) onFlag(openId, { archived: cur.archivedAt === null }); // only the Inbox has an archive
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openId, setOpenId, onFlag, access.canEdit, qc, form.id]);

  const changeShow = (v: InboxShow) => {
    setShow(v);
    resetSel();
    setConfirm(null);
  };
  const changeFilters = useCallback(
    (f: FilterState) => {
      setFilterState(f);
      resetSel();
      setConfirm(null);
    },
    [resetSel],
  );
  const changeView = (v: SubmissionView) => {
    setView(v);
    resetSel();
    setConfirm(null);
  };
  const onSearch = useCallback(
    (term: string) => {
      setQ(term);
      resetSel();
      setConfirm(null);
    },
    [resetSel],
  );

  const allChecked = items.length > 0 && selected.size >= items.length && items.every((i) => selected.has(i.id));
  const someChecked = selected.size > 0 && !allChecked;
  const busy = mark.isPending || del.isPending || flag.isPending;
  // A bulk confirm follows the live selection; it closes if the selection empties.
  const pendingDelete = confirm === "selection" ? [...selected] : confirm ? [confirm] : [];
  const confirming = pendingDelete.length > 0;
  const detailOnly = !!openId && !split;
  // The Lead column only appears once a loaded submission has lead data.
  const leadCol = access.leads && items.some((i) => i.leadStatus || i.assigneeUserId || i.followUpAt);
  const splitOpen = !!openId && split;

  return (
    <div className="space-y-4">
      {detailOnly && (
        <div className="-mb-1">
          <Button variant="ghost" size="xs" className="-ml-2.5" onClick={closeDetail}>
            <ArrowLeft aria-hidden="true" /> Back to submissions
          </Button>
        </div>
      )}
      {access.insights && !detailOnly && <InsightsCard formId={form.id} />}
      <div className={cn("flex flex-col gap-3 lg:flex-row lg:items-center", detailOnly && "hidden")}>
        <div className="flex flex-wrap items-center gap-2">
          <Tabs value={view} onValueChange={(v) => changeView(v as SubmissionView)}>
            <TabsList aria-label="Folder">
              <TabsTrigger value="inbox">
                <Inbox aria-hidden="true" /> Inbox
              </TabsTrigger>
              <TabsTrigger value="spam">
                <ShieldAlert aria-hidden="true" /> Spam
                {spamCount > 0 && (
                  <span className="rounded-[4px] bg-soft-red/[0.12] px-1.5 text-xs text-soft-red tabular-nums" aria-label={`${spamCount} in spam`}>
                    {fmtNumber(spamCount)}
                  </span>
                )}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {view === "inbox" && (
            <Tabs value={show} onValueChange={(v) => changeShow(v as InboxShow)}>
              <TabsList aria-label="Show">
                <TabsTrigger value="all">All</TabsTrigger>
                <TabsTrigger value="unread">Unread</TabsTrigger>
                <TabsTrigger value="starred">
                  <Star aria-hidden="true" /> Starred
                </TabsTrigger>
                <TabsTrigger value="archived">
                  <Archive aria-hidden="true" /> Archived
                </TabsTrigger>
              </TabsList>
            </Tabs>
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-2 md:flex-row md:items-center">
          <SubmissionSearch onSearch={onSearch} />
          <div className="flex flex-wrap items-center gap-1 md:ml-auto">
            <Button
              variant="ghost"
              size="xs"
              className="max-md:-ml-2.5"
              aria-expanded={filtersOpen}
              aria-controls="submission-filters"
              onClick={() => setFiltersOpen(!filtersOpen)}
            >
              <ListFilter aria-hidden="true" /> Filters
              {filterCount > 0 && (
                <span className="rounded-[4px] bg-soft-lime/[0.12] px-1.5 text-xs text-soft-lime tabular-nums" aria-label={`${filterCount} active`}>
                  {filterCount}
                </span>
              )}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="xs" disabled={allCols.length === 0}>
                  <Columns3 aria-hidden="true" /> Columns
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuLabel>Choose visible columns</DropdownMenuLabel>
                {allCols.length > 6 && (
                  <div className="px-1 pb-1">
                    <Input
                      aria-label="Filter columns"
                      placeholder="Filter…"
                      value={colFilter}
                      onChange={(e) => setColFilter(e.target.value)}
                      onKeyDown={(e) => e.stopPropagation()}
                      className="h-8"
                    />
                  </div>
                )}
                <DropdownMenuSeparator />
                {allCols
                  .filter((c) => c.toLowerCase().includes(colFilter.trim().toLowerCase()))
                  .map((c) => (
                    <DropdownMenuCheckboxItem key={c} checked={visibleCols.includes(c)} onCheckedChange={(v) => toggleCol(c, v === true)} onSelect={(e) => e.preventDefault()}>
                      <span className="max-w-56 truncate">{c}</span>
                    </DropdownMenuCheckboxItem>
                  ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={(e) => (e.preventDefault(), setHidden([]))} disabled={visibleCols.length === allCols.length}>
                  Show all
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={(e) => (e.preventDefault(), setHidden(null))} disabled={hidden === null}>
                  Reset to default
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button variant="ghost" size="xs" onClick={() => setExportOpen(true)} aria-haspopup="dialog">
              <Download aria-hidden="true" /> Export
            </Button>
            <ExportDialog
              open={exportOpen}
              onOpenChange={setExportOpen}
              formId={form.id}
              view={view}
              fields={allCols}
              selected={[...selected]}
            />
            <Button variant="ghost" size="iconXs" aria-label="Refresh" onClick={refresh} disabled={list.isFetching}>
              <RefreshCw className={cn(list.isFetching && !list.isFetchingNextPage && "animate-spin")} aria-hidden="true" />
            </Button>
            <Button asChild variant="ghost" size="xs">
              <a href={siteUrl(DOCS.submitApi)}>
                <Code2 aria-hidden="true" /> Use the API
              </a>
            </Button>
          </div>
        </div>
      </div>

      {filtersOpen && !detailOnly && (
        <div id="submission-filters">
          <FilterBar value={filterState} onChange={changeFilters} fields={allCols} leads={access.leads} />
        </div>
      )}

      <BulkBar
        count={selected.size}
        canEdit={access.canEdit}
        archivedView={view === "inbox" && show === "archived"}
        onStar={() => flag.mutate({ ids: [...selected], patch: { starred: true } })}
        onArchive={() => flag.mutate({ ids: [...selected], patch: { archived: !(view === "inbox" && show === "archived") } })}
        view={view}
        busy={busy}
        confirmCount={pendingDelete.length}
        onMark={() => mark.mutate({ ids: [...selected], spam: view === "inbox" })}
        onDelete={() => setConfirm("selection")}
        onConfirmDelete={() => {
          const ids = pendingDelete;
          setConfirm(null);
          del.mutate(ids);
        }}
        onCancelDelete={() => {
          const single = confirm !== "selection" ? confirm : null;
          setConfirm(null);
          if (single) requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-open-id="${CSS.escape(single)}"]`)?.focus());
        }}
        onClear={resetSel}
      />

      <div className={cn(EDGE, splitOpen && "grid grid-cols-[minmax(300px,380px)_minmax(0,1fr)] border-t border-white/[0.06]")}>
      <div
        className={cn(
          "transition-opacity duration-150 ease-out",
          splitOpen ? "min-w-0 border-r border-white/[0.06]" : "border-t border-white/[0.06]",
          stale && "pointer-events-none opacity-60",
          (selected.size > 0 || confirming) && "max-sm:pb-24",
          detailOnly && "hidden",
        )}
        aria-busy={stale || undefined}
      >
        {list.isLoading ? (
          <div className="space-y-3 px-gutter py-5" aria-busy="true">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-10" />
            ))}
          </div>
        ) : list.isError && !list.data ? (
          <div className="px-gutter">
            <ErrorCard error={list.error} retry={() => list.refetch()} />
          </div>
        ) : items.length === 0 ? (
          <div className="px-gutter">
            <EmptyState
              icon={view === "inbox" ? <Inbox /> : <ShieldCheck />}
              title={filtering ? "No matches" : view === "inbox" ? "No submissions yet" : "No spam"}
              cards={
                !filtering && view === "inbox"
                  ? [
                      { icon: <MessageSquare />, title: "New message", meta: "From your contact page" },
                      { icon: <Inbox />, title: "Quote request", meta: "Lands here instantly" },
                      { icon: <Mail />, title: "Newsletter signup", meta: "Emailed to you too" },
                    ]
                  : undefined
              }
              action={
                !filtering && view === "inbox" ? (
                  <Button asChild size="pillLg">
                    <Link to={`/forms/${form.id}/setup`}>Send a test submission</Link>
                  </Button>
                ) : undefined
              }
              secondaryAction={
                !filtering && view === "inbox" ? (
                  <Button asChild size="pillLg" variant="secondary">
                    <a href={siteUrl(DOCS.htmlForms)}>Add the form to your site</a>
                  </Button>
                ) : undefined
              }
            >
              {filtering
                ? lastPage?.searchWindowExhausted
                  ? "Nothing in the most recent 2,000 submissions."
                  : q
                    ? "Try a different word."
                    : show === "archived" && filterCount === 0
                      ? "Archived submissions show up here."
                      : "Try different filters."
                : view === "inbox"
                  ? "Add the code to your site or send a test submission from Setup."
                  : "Submissions caught by the spam filter show up here."}
            </EmptyState>
          </div>
        ) : !desktop || splitOpen ? (
          <ul aria-label="Submissions">
            {items.map((s) => (
              <Card key={s.id} s={s} active={s.id === openId} selected={selected.has(s.id)} onSelect={onSelect} onOpen={onOpen} onPrefetch={onPrefetch} showLead={access.leads} />
            ))}
          </ul>
        ) : (
          <div className="w-full overflow-x-auto">
            <table className="w-full table-fixed text-sm" style={{ minWidth: 52 + Math.max(1, visibleCols.length) * 224 + (leadCol ? 120 : 0) + 120 + 100 }}>
              <colgroup>
                <col className="w-[52px]" />
                {visibleCols.length === 0 ? <col /> : visibleCols.map((c) => <col key={c} />)}
                {leadCol && <col className="w-[120px]" />}
                <col className="w-[120px]" />
                <col className="w-[100px]" />
              </colgroup>
              <thead>
                <tr className="border-b border-white/[0.06] text-left text-[13px] text-fog [&>th]:bg-carbon">
                  <th scope="col" className="sticky left-0 z-[1] py-2 pr-3 pl-6">
                    <Checkbox
                      className="align-middle"
                      aria-label="Select all loaded submissions"
                      checked={allChecked}
                      ref={(el) => {
                        if (el) el.indeterminate = someChecked;
                      }}
                      onChange={(e) => setSelected(e.target.checked ? new Set(items.map((i) => i.id)) : new Set())}
                    />
                  </th>
                  {visibleCols.length === 0 && (
                    <th scope="col" className="sticky left-[52px] z-[1] px-3 py-2 font-[510]">
                      Submission
                    </th>
                  )}
                  {visibleCols.map((c, i) => (
                    <th key={c} scope="col" title={c} className={cn("truncate px-3 py-2 font-[510] first-letter:uppercase", i === 0 && "sticky left-[52px] z-[1]")}>
                      {c}
                    </th>
                  ))}
                  {leadCol && (
                    <th scope="col" className="px-3 py-2 font-[510]">
                      Lead
                    </th>
                  )}
                  <th scope="col" className="sticky right-[100px] z-[1] px-3 py-2 font-[510]">
                    Date
                  </th>
                  <th scope="col" className="sticky right-0 z-[1] py-2 pr-6 pl-3">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((s) => (
                  <Row
                    key={s.id}
                    s={s}
                    cols={visibleCols}
                    selected={selected.has(s.id)}
                    onSelect={onSelect}
                    onOpen={onOpen}
                    onPrefetch={onPrefetch}
                    onMark={onMark}
                    onFlag={onFlag}
                    canEdit={access.canEdit}
                    leadCol={leadCol}
                    onDelete={onAskDelete}
                    busy={busy}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list.hasNextPage && (
          <div className="flex justify-center px-gutter py-3">
            <Button variant="secondary" size="sm" onClick={() => list.fetchNextPage()} disabled={list.isFetchingNextPage}>
              <span className="grid">
                <span className={cn("col-start-1 row-start-1", list.isFetchingNextPage && "invisible")}>
                  {lastPage?.searchWindowExhausted ? "Search older" : "Load more"}
                </span>
                <span className={cn("col-start-1 row-start-1", !list.isFetchingNextPage && "invisible")}>Loading…</span>
              </span>
            </Button>
          </div>
        )}
      </div>

      {openId && (
        <SubmissionPanel
          key={openId}
          form={form}
          id={openId}
          split={split}
          onClose={closeDetail}
          busy={busy}
          onMark={onMark}
          onFlag={onFlag}
          onDelete={onDeleteNow}
        />
      )}
      </div>
    </div>
  );
}

/** Search box with its own state, so typing never re-renders the table. Debounced; Enter searches at once. */
const SubmissionSearch = memo(function SubmissionSearch({ onSearch }: { onSearch: (q: string) => void }) {
  const [value, setValue] = useState("");
  const last = useRef("");
  const run = useCallback(
    (v: string) => {
      const t = v.trim();
      if (t === last.current) return;
      last.current = t;
      onSearch(t);
    },
    [onSearch],
  );
  useEffect(() => {
    const t = window.setTimeout(() => run(value), 300);
    return () => window.clearTimeout(t);
  }, [value, run]);
  return (
    <form
      role="search"
      className="flex min-w-0 flex-1 items-center gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        run(value);
      }}
    >
      <label htmlFor="sub-search" className="sr-only">
        Search submissions
      </label>
      <div className="relative min-w-0 flex-1 md:max-w-64">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ash" aria-hidden="true" />
        <Input
          id="sub-search"
          data-shortcut-search
          type="search"
          inputMode="search"
          enterKeyHint="search"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="Search name, email, text"
          maxLength={40}
          className="pl-9 md:h-7"
        />
      </div>
      {value && (
        <Button
          type="button"
          variant="ghost"
          size="iconXs"
          aria-label="Clear search"
          onClick={() => {
            setValue("");
            run("");
          }}
        >
          <X aria-hidden="true" />
        </Button>
      )}
    </form>
  );
});

/**
 * Floating bulk actions. Always mounted and driven by a transition, so it exits too (shorter than it enters) and
 * a quick re-check turns it around mid-way. Centred on the panel (sidebar-aware); edge-attached on phones.
 * Delete turns the bar itself into the confirm ("Delete 3 submissions?") instead of opening a dialog.
 */
function BulkBar({
  count,
  canEdit,
  archivedView,
  onStar,
  onArchive,
  view,
  busy,
  confirmCount,
  onMark,
  onDelete,
  onConfirmDelete,
  onCancelDelete,
  onClear,
}: {
  count: number;
  canEdit: boolean;
  archivedView: boolean;
  onStar: () => void;
  onArchive: () => void;
  view: SubmissionView;
  busy: boolean;
  confirmCount: number;
  onMark: () => void;
  onDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
  onClear: () => void;
}) {
  const shell = useShell();
  const confirming = confirmCount > 0;
  const open = count > 0 || confirming;
  const shown = useRef({ count, confirmCount });
  if (open) shown.current = { count, confirmCount }; // keep the last content on screen while it leaves
  const n = shown.current.count;
  const c = shown.current.confirmCount;
  const spamLabel = view === "inbox" ? "Mark as spam" : "Not spam";
  const cancelRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    // Into the confirm: focus Cancel (the safe choice). Back out of it with a selection left: focus Delete again.
    if (confirming) cancelRef.current?.focus();
    else if (wasConfirming.current && count > 0 && document.activeElement === document.body) deleteRef.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming, count]);
  return (
    <div
      className={cn(
        "pointer-events-none fixed inset-x-0 z-30 my-0 flex justify-center",
        "bottom-[calc(1.5rem+env(safe-area-inset-bottom))] px-4 max-sm:bottom-0 max-sm:px-0 lg:pr-2",
        shell.collapsed ? "lg:pl-14" : "lg:pl-[244px]",
      )}
    >
      <div
        role="region"
        aria-label={c > 0 ? "Confirm delete" : "Bulk actions"}
        inert={!open}
        data-open={open}
        onKeyDown={(e) => {
          if (e.key === "Escape" && confirming) {
            e.preventDefault();
            onCancelDelete();
          }
        }}
        className={cn(
          "flex items-center gap-2 rounded-[10px] border bg-obsidian px-3 py-2 text-sm shadow-[0_12px_32px_rgb(0_0_0/0.55)]",
          c > 0 ? "border-soft-red/[0.24]" : "border-white/[0.08]",
          "max-sm:w-full max-sm:justify-between max-sm:rounded-none max-sm:border-x-0 max-sm:border-b-0 max-sm:px-gutter max-sm:pb-[calc(0.5rem+env(safe-area-inset-bottom))]",
          "transition-[opacity,translate,scale] ease-(--ease-out) motion-reduce:translate-y-0 motion-reduce:scale-100",
          open ? "pointer-events-auto opacity-100 duration-200" : "translate-y-2 scale-[0.98] opacity-0 duration-150",
        )}
      >
        {c > 0 ? (
          <>
            <p className="min-w-0 px-1 text-paper tabular-nums" aria-live="polite">
              {c === 1 ? "Delete this submission?" : `Delete ${fmtNumber(c)} submissions?`}{" "}
              <span className="text-fog max-sm:block">This can&apos;t be undone.</span>
            </p>
            <div className="flex shrink-0 items-center gap-1 sm:gap-2">
              <Button size="xs" variant="destructive" disabled={busy} onClick={onConfirmDelete}>
                <Trash2 aria-hidden="true" /> Delete
              </Button>
              <Button ref={cancelRef} size="xs" variant="ghost" onClick={onCancelDelete}>
                Cancel
              </Button>
            </div>
          </>
        ) : (
          <>
            <span className="px-1 whitespace-nowrap text-paper tabular-nums">{n} selected</span>
            <div className="flex items-center gap-1 sm:gap-2">
              {canEdit && (
                <Button size="xs" variant="secondary" disabled={busy} onClick={onStar} title="Star">
                  <Star aria-hidden="true" />
                  <span className="max-sm:sr-only">Star</span>
                </Button>
              )}
              {canEdit && view === "inbox" && (
                <Button size="xs" variant="secondary" disabled={busy} onClick={onArchive} title={archivedView ? "Move to Inbox" : "Archive"}>
                  {archivedView ? <ArchiveRestore aria-hidden="true" /> : <Archive aria-hidden="true" />}
                  <span className="max-sm:sr-only">{archivedView ? "Move to Inbox" : "Archive"}</span>
                </Button>
              )}
              <Button size="xs" variant="secondary" disabled={busy} onClick={onMark} title={spamLabel}>
                {view === "inbox" ? <ShieldAlert aria-hidden="true" /> : <ShieldCheck aria-hidden="true" />}
                <span className="max-sm:sr-only">{spamLabel}</span>
              </Button>
              <Button ref={deleteRef} size="xs" variant="outlineDanger" disabled={busy} onClick={onDelete} title="Delete">
                <Trash2 aria-hidden="true" />
                <span className="max-sm:sr-only">Delete</span>
              </Button>
              <Button size="xs" variant="ghost" onClick={onClear} title="Clear selection">
                <X className="sm:hidden" aria-hidden="true" />
                <span className="max-sm:sr-only">Clear</span>
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

type RowHandlers = {
  onSelect: (id: string, on: boolean) => void;
  onOpen: (id: string) => void;
  onPrefetch: (id: string) => void;
};

/** Phone card. The checkbox gets a 44px hit area so a near miss selects instead of opening. */
const Card = memo(function Card({
  s,
  selected,
  active,
  onSelect,
  onOpen,
  onPrefetch,
  showLead,
}: { s: SubmissionListItem; selected: boolean; active?: boolean; showLead?: boolean } & RowHandlers) {
  const first = s.fields[0]?.[1] || rowLabel(s);
  return (
    <li
      className={cn(
        "group/row relative flex min-h-12 items-start border-b border-white/[0.06] px-gutter py-3 transition-colors duration-150 active:bg-white/[0.05]",
        selected && "bg-white/[0.04]",
        active && "bg-white/[0.06] shadow-[inset_2px_0_0_var(--color-soft-lime)]",
      )}
    >
      {!s.isRead && <span className="absolute top-[19px] left-[5px] size-1.5 rounded-full bg-soft-lime" aria-label="Unread" role="img" />}
      <label className="relative z-10 -my-3 -ml-3 flex size-11 shrink-0 items-center justify-center">
        <Checkbox
          className="size-5"
          aria-label={`Select submission from ${s.senderName ?? s.email ?? "anonymous sender"}`}
          checked={selected}
          onChange={(e) => onSelect(s.id, e.target.checked)}
        />
      </label>
      <button
        type="button"
        data-open-id={s.id}
        aria-current={active ? "true" : undefined}
        onPointerDown={() => onPrefetch(s.id)}
        onClick={() => onOpen(s.id)}
        className={cn(ROW_LINK, "min-w-0 flex-1 text-left")}
      >
        <span className="flex items-baseline gap-3">
          <span dir="auto" className={cn("min-w-0 flex-1 truncate text-start text-sm/5", s.isRead ? "font-[510] text-mist" : "font-[590] text-paper")}>
            {first}
          </span>
          {s.isStarred && <Star className="size-3.5 shrink-0 self-center fill-soft-lime text-soft-lime" aria-label="Starred" role="img" />}
          <span className="shrink-0 text-[13px]/5 text-fog tabular-nums">{fmtRelative(s.createdAt)}</span>
        </span>
        <span className="flex items-center gap-2">
          <span dir="auto" className="block min-w-0 flex-1 truncate text-start text-[13px]/5 text-fog">
            {s.preview || "(no text)"}
          </span>
          {showLead && s.leadStatus && <LeadPill status={s.leadStatus} className="shrink-0" />}
        </span>
      </button>
    </li>
  );
});

const STICKY_BG = "[&>td]:bg-carbon hover:[&>td]:bg-[#161718] hover:[&>td]:transition-colors hover:[&>td]:duration-150";

const Row = memo(function Row({
  s,
  cols,
  selected,
  onSelect,
  onOpen,
  onPrefetch,
  onMark,
  onFlag,
  canEdit,
  leadCol,
  onDelete,
  busy,
}: {
  s: SubmissionListItem;
  cols: string[];
  selected: boolean;
  onMark: (id: string, spam: boolean) => void;
  onFlag: (id: string, patch: FlagPatch) => void;
  canEdit: boolean;
  leadCol: boolean;
  onDelete: (id: string) => void;
  busy: boolean;
} & RowHandlers) {
  const values = new Map(s.fields);
  const label = s.senderName ?? s.email ?? "anonymous sender";
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  return (
    <tr
      className={cn("group/row h-12 cursor-pointer border-b border-white/[0.06]", STICKY_BG, selected && "[&>td]:bg-[#191a1b]")}
      onPointerDown={() => onPrefetch(s.id)}
      onClick={() => onOpen(s.id)}
    >
      <td className="sticky left-0 z-[1] py-2 pr-3 pl-6" onClick={stop} onPointerDown={stop}>
        {/* Unread dot sits in the gutter, so names always start on the column edge. */}
        {!s.isRead && <span className="absolute top-1/2 left-2.5 size-1.5 -translate-y-1/2 rounded-full bg-soft-lime" aria-label="Unread" role="img" />}
        <Checkbox className="align-middle" aria-label={`Select submission from ${label}`} checked={selected} onChange={(e) => onSelect(s.id, e.target.checked)} />
      </td>
      {cols.length === 0 && (
        <td dir="auto" className="sticky left-[52px] z-[1] truncate px-3 py-2 text-start text-mist">
          {s.preview || "(no text)"}
        </td>
      )}
      {cols.map((c, i) => {
        const v = values.get(c);
        return (
          <td
            key={c}
            dir="auto"
            title={v || undefined}
            className={cn(
              "truncate px-3 py-2 text-start",
              i === 0 && "sticky left-[52px] z-[1]",
              !s.isRead && i === 0 ? "font-[590] text-paper" : i === 0 ? "font-[510] text-bone group-hover/row:text-paper" : "text-mist group-hover/row:text-paper",
            )}
          >
            {i === 0 ? (
              <button
                type="button"
                data-open-id={s.id}
                className="max-w-full truncate text-start focus-visible:outline-2 focus-visible:outline-soft-lime"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpen(s.id);
                }}
              >
                {v || <span className="font-[510] text-fog">{rowLabel(s)}</span>}
              </button>
            ) : (
              v || <span className="text-ash">—</span>
            )}
          </td>
        );
      })}
      {leadCol && (
        <td className="truncate px-3 py-2 text-[13px] text-fog">
          {s.leadStatus ? <LeadPill status={s.leadStatus} /> : null}
          {s.followUpAt && (
            <span className={cn("ml-1.5 tabular-nums", isOverdue(s.followUpAt) && "text-soft-amber")} title={`Follow up ${fmtDay(s.followUpAt)}`}>
              {fmtDay(s.followUpAt).replace(/,? \d{4}$/, "")}
            </span>
          )}
        </td>
      )}
      <td className="sticky right-[100px] z-[1] truncate px-3 py-2 text-[13px] text-fog tabular-nums" title={fmtDate(s.createdAt)}>
        {fmtRelative(s.createdAt)}
        {s.isSpam && s.spamReason && (
          <Badge variant="danger" className="ml-2" title={s.spamReason}>
            {spamReasonLabel(s.spamReason)}
          </Badge>
        )}
      </td>
      <td className="row-actions sticky right-0 z-[1] py-1 pr-6 pl-3 text-right whitespace-nowrap" onClick={stop} onPointerDown={stop}>
        {canEdit || s.isStarred ? (
          <Button
            variant="ghost"
            size="iconXs"
            aria-label={s.isStarred ? `Unstar submission from ${label}` : `Star submission from ${label}`}
            aria-pressed={s.isStarred}
            disabled={!canEdit}
            onClick={() => onFlag(s.id, { starred: !s.isStarred })}
            className={cn(!s.isStarred && "pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100 pointer-fine:focus-visible:opacity-100")}
          >
            <Star className={cn(s.isStarred && "fill-soft-lime text-soft-lime")} aria-hidden="true" />
          </Button>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="iconXs" className="-mr-1.5" aria-label={`Actions for submission from ${label}`}>
              <MoreHorizontal aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => onOpen(s.id)}>
              <Eye aria-hidden="true" /> View
            </DropdownMenuItem>
            {canEdit && (
              <>
                <DropdownMenuItem onSelect={() => onFlag(s.id, { starred: !s.isStarred })} disabled={busy}>
                  <Star aria-hidden="true" /> {s.isStarred ? "Unstar" : "Star"}
                </DropdownMenuItem>
                {!s.isSpam && (
                  <DropdownMenuItem onSelect={() => onFlag(s.id, { archived: s.archivedAt === null })} disabled={busy}>
                    {s.archivedAt === null ? <Archive aria-hidden="true" /> : <ArchiveRestore aria-hidden="true" />}
                    {s.archivedAt === null ? "Archive" : "Move to Inbox"}
                  </DropdownMenuItem>
                )}
                {s.isRead && (
                  <DropdownMenuItem onSelect={() => onFlag(s.id, { read: false })} disabled={busy}>
                    <CircleDot aria-hidden="true" /> Mark as unread
                  </DropdownMenuItem>
                )}
              </>
            )}
            <DropdownMenuItem onSelect={() => onMark(s.id, !s.isSpam)} disabled={busy}>
              {s.isSpam ? <ShieldCheck aria-hidden="true" /> : <ShieldAlert aria-hidden="true" />}
              {s.isSpam ? "Not spam" : "Mark as spam"}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="danger" onSelect={() => onDelete(s.id)} disabled={busy}>
              <Trash2 aria-hidden="true" /> Delete…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </td>
    </tr>
  );
});

function FieldValue({ value }: { value: string }) {
  const url = /^https?:\/\//i.test(value.trim()) ? safeHttpUrl(value.trim()) : null;
  if (url)
    return (
      <a href={url} target="_blank" rel="noopener noreferrer nofollow ugc" className="break-all text-mist underline underline-offset-2 hover:text-paper">
        {value}
      </a>
    );
  return (
    <span dir="auto" className="break-words whitespace-pre-wrap">
      {value}
    </span>
  );
}

/**
 * The open submission, shown in the page (no sheet): beside the list from lg up, in place of it below lg.
 * Delete asks inline in the action row. Keyed by id, so switching submissions resets the confirm.
 */
function SubmissionPanel({
  form,
  id,
  split,
  onClose,
  onMark,
  onFlag,
  onDelete,
  busy,
}: {
  form: FormDetail;
  id: string;
  split: boolean;
  onClose: () => void;
  onMark: (id: string, spam: boolean) => void;
  onFlag: (id: string, patch: FlagPatch) => void;
  onDelete: (id: string) => void;
  busy: boolean;
}) {
  const qc = useQueryClient();
  const access = useInboxAccess();
  const [confirming, setConfirming] = useState(false);
  const [editing, setEditing] = useState(false);
  const [params] = useSearchParams();
  const spamRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const detail = useQuery({
    ...detailQuery(form.id, id),
    // Open with the row's content straight away; the full detail swaps in when it lands.
    placeholderData: () => {
      const row = findCachedRow(qc, form.id, id);
      return row ? { ok: true as const, submission: rowAsDetail(row) } : undefined;
    },
  });
  const s = detail.data?.submission;
  const partial = detail.isPlaceholderData;
  const fromSpamLink = params.get(EMAIL_ACTION) === "spam" && !!s && !s.isSpam;
  useEffect(() => {
    if (fromSpamLink) spamRef.current?.focus();
  }, [fromSpamLink]);
  // Below lg the panel replaces the list, so move focus to it. Beside the list, focus stays put so the list can
  // still be browsed with the keyboard.
  useEffect(() => {
    if (!split) headingRef.current?.focus();
  }, [split]);
  const firstConfirm = useRef(true);
  useEffect(() => {
    if (firstConfirm.current) {
      firstConfirm.current = false;
      return;
    }
    (confirming ? cancelRef : deleteRef).current?.focus();
  }, [confirming]);
  const copyAll = s ? s.fields.map(([k, v]) => `${k}: ${v}`).join("\n") : "";
  return (
    <section
      aria-labelledby="submission-title"
      className={cn(
        "flex min-w-0 flex-col",
        split ? "sticky top-[52px] max-h-[calc(100dvh-68px)] overflow-y-auto overscroll-contain" : "border-t border-white/[0.06]",
      )}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented) return;
        e.preventDefault();
        if (confirming) setConfirming(false);
        else if (split) onClose();
      }}
    >
      <div className={cn("flex items-start gap-3 border-b border-white/[0.06] py-4", split ? "px-6" : "px-gutter")}>
        <div className="min-w-0 flex-1">
          <h2
            id="submission-title"
            ref={headingRef}
            tabIndex={-1}
            dir="auto"
            className="truncate text-start text-[15px]/6 font-[590] tracking-[-0.012em] text-paper focus:outline-none"
            title={s ? (s.subject ?? undefined) : undefined}
          >
            {s ? (s.subject ?? `From ${s.senderName ?? s.email ?? "anonymous"}`) : "Submission"}
          </h2>
          <p className="mt-0.5 text-[13px]/5 text-fog">{s ? `Received ${fmtDate(s.createdAt)}` : "Loading…"}</p>
        </div>
        {s && (access.canEdit || s.isStarred) && (
          <Button
            variant="ghost"
            size="iconXs"
            aria-label={s.isStarred ? "Unstar" : "Star"}
            aria-pressed={s.isStarred}
            title={access.canEdit ? `${s.isStarred ? "Unstar" : "Star"} (S)` : "Starred"}
            disabled={!access.canEdit}
            onClick={() => onFlag(s.id, { starred: !s.isStarred })}
          >
            <Star className={cn(s.isStarred && "fill-soft-lime text-soft-lime")} aria-hidden="true" />
          </Button>
        )}
        {s && access.edit && !partial && !editing && s.fields.length > 0 && (
          <Button variant="ghost" size="iconXs" aria-label="Edit fields" title="Edit fields" onClick={() => setEditing(true)}>
            <Pencil aria-hidden="true" />
          </Button>
        )}
        {s && <CopyButton value={copyAll} label="Copy all fields" iconOnly variant="ghost" />}
        {split && (
          <Button variant="ghost" size="iconXs" aria-label="Close submission" title="Close (Esc)" onClick={onClose}>
            <X aria-hidden="true" />
          </Button>
        )}
      </div>
      <div className={cn("flex-1 space-y-4 py-5", split ? "px-6" : "px-gutter")}>
        {detail.isError && !s ? (
          <p role="alert" className="text-sm text-soft-red">
            {errorMessage(detail.error)}
          </p>
        ) : s ? (
          <>
            {s.isSpam && (
              <p className="rounded-[8px] bg-soft-red/[0.08] px-3 py-2 text-sm text-soft-red">Marked as spam{s.spamReason ? ` (${spamReasonLabel(s.spamReason)})` : ""}. It was not emailed.</p>
            )}
            {s.archivedAt !== null && (
              <p className="rounded-[8px] bg-white/[0.04] px-3 py-2 text-sm text-mist">Archived {fmtRelative(s.archivedAt).toLowerCase()}. It stays out of the inbox until you move it back.</p>
            )}
            {editing ? (
              <EditFieldsForm formId={form.id} s={s} onDone={() => setEditing(false)} />
            ) : (
              <dl className="divide-y divide-white/[0.06] overflow-hidden rounded-[8px] shadow-card">
                {s.fields.map(([k, v], i) => (
                  <div key={`${k}-${i}`} className="group/field relative grid gap-1 px-4 py-3 pr-12">
                    <dt className="text-[12.5px] break-words text-fog">{k}</dt>
                    <dd className="text-sm text-paper">
                      <FieldValue value={v} />
                      {v && (
                        <span className="absolute top-2 right-2 opacity-100 transition-opacity duration-150 pointer-fine:opacity-0 pointer-fine:group-hover/field:opacity-100 pointer-fine:focus-within:opacity-100">
                          <CopyButton value={v} label={`Copy ${k}`} iconOnly variant="ghost" />
                        </span>
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            {!partial && <Attachments formId={form.id} submissionId={s.id} attachments={s.attachments} />}
            {!partial && <LeadSection formId={form.id} s={s} />}
            <div>
              <h3 className="mb-2 text-[12.5px] font-[510] text-fog">Details</h3>
              <dl className="space-y-1 text-[12.5px] text-fog">
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0">Date</dt>
                  <dd className="text-mist">{fmtDate(s.createdAt)}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0">Country</dt>
                  <dd className="text-mist">{partial ? "…" : (s.country ?? "Unknown")}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0">IP address</dt>
                  <dd className="min-w-0 text-mist">
                    {partial ? (
                      "…"
                    ) : s.ipAddress ? (
                      <span className="inline-flex max-w-full items-center gap-1">
                        <span className="truncate font-mono">{s.ipAddress}</span>
                        <CopyButton value={s.ipAddress} label="Copy IP address" iconOnly variant="ghost" />
                      </span>
                    ) : (
                      <>
                        Not recorded.{" "}
                        <Link to={`/forms/${form.id}/settings`} className="underline-offset-2 transition-colors duration-150 hover:text-paper hover:underline">
                          Change in Settings
                        </Link>
                      </>
                    )}
                  </dd>
                </div>
                {s.siteUrl && (
                  <div className="flex gap-2">
                    <dt className="w-20 shrink-0">Page</dt>
                    <dd className="min-w-0 truncate text-mist" title={s.siteUrl}>
                      {s.siteUrl}
                    </dd>
                  </div>
                )}
                {!partial && <SourceRows source={s.source} />}
                {s.editedAt && (
                  <div className="flex gap-2">
                    <dt className="w-20 shrink-0">Edited</dt>
                    <dd className="text-mist">{fmtDate(s.editedAt)}</dd>
                  </div>
                )}
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0">ID</dt>
                  <dd className="min-w-0 truncate font-mono text-mist">{s.id}</dd>
                </div>
              </dl>
            </div>
            {!partial && <NotesSection formId={form.id} s={s} />}
          </>
        ) : (
          <div className="space-y-2" aria-busy="true">
            <Skeleton className="h-6" />
            <Skeleton className="h-6" />
            <Skeleton className="h-16" />
          </div>
        )}
      </div>
      {s && (
        <div
          className={cn(
            "sticky bottom-0 border-t border-white/[0.06] bg-carbon py-4",
            split ? "px-6" : "px-gutter pb-[calc(1rem+env(safe-area-inset-bottom))]",
          )}
        >
          {confirming ? (
            <div role="group" aria-label="Confirm delete" className="flex flex-wrap items-center gap-2">
              <p className="mr-auto text-sm text-paper" aria-live="polite">
                Delete this submission? <span className="text-fog">This can&apos;t be undone.</span>
              </p>
              <Button variant="destructive" disabled={busy} onClick={() => onDelete(s.id)}>
                <Trash2 aria-hidden="true" /> Delete
              </Button>
              <Button ref={cancelRef} variant="secondary" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {fromSpamLink && (
                <p className="w-full text-[13px]/5 text-fog" role="status">
                  Opened from your email. Press Mark as spam to move it to Spam.
                </p>
              )}
              <Button ref={deleteRef} variant="outlineDanger" className="mr-auto" disabled={busy} onClick={() => setConfirming(true)}>
                <Trash2 aria-hidden="true" /> Delete
              </Button>
              {access.canEdit && !s.isSpam && (
                <Button variant="secondary" disabled={busy} title={`${s.archivedAt === null ? "Archive" : "Move to Inbox"} (E)`} onClick={() => onFlag(s.id, { archived: s.archivedAt === null })}>
                  {s.archivedAt === null ? <Archive aria-hidden="true" /> : <ArchiveRestore aria-hidden="true" />}
                  {s.archivedAt === null ? "Archive" : "Move to Inbox"}
                </Button>
              )}
              {access.canEdit && (
                <Button
                  variant="secondary"
                  size="icon"
                  aria-label="Mark as unread"
                  title="Mark as unread"
                  disabled={busy}
                  onClick={() => {
                    onFlag(s.id, { read: false });
                    onClose();
                  }}
                >
                  <CircleDot aria-hidden="true" />
                </Button>
              )}
              <Button ref={spamRef} variant="secondary" disabled={busy} onClick={() => onMark(s.id, !s.isSpam)}>
                {s.isSpam ? <ShieldCheck aria-hidden="true" /> : <ShieldAlert aria-hidden="true" />}
                {s.isSpam ? "Not spam" : "Mark as spam"}
              </Button>
              {s.email && (
                <Button asChild>
                  <a href={`mailto:${encodeURIComponent(s.email)}`}>Reply</a>
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * CSV export: every field or a chosen set, of the whole folder or only the selected rows. The ID, date, email and
 * subject columns are always in the file. The server caps exports per hour; a refusal shows as a toast.
 */
function ExportDialog({
  open,
  onOpenChange,
  formId,
  view,
  fields,
  selected,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  formId: string;
  view: SubmissionView;
  fields: string[];
  selected: string[];
}) {
  const [rows, setRows] = useState<"all" | "selected">("all");
  const [format, setFormat] = useState<"csv" | "json">("csv");
  const [allFields, setAllFields] = useState(true);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const folder = view === "inbox" ? "Inbox" : "Spam";
  const canSelected = selected.length > 0 && selected.length <= MAX_EXPORT_IDS;

  // Each time it opens: selected rows when there is a selection, every field, all fields ticked in the list.
  useEffect(() => {
    if (!open) return;
    setRows(selected.length > 0 && selected.length <= MAX_EXPORT_IDS ? "selected" : "all");
    setAllFields(true);
    setPicked(new Set(fields));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const chosen = fields.filter((f) => picked.has(f));
  const fieldsParam = chosen.join(",");
  const noFields = !allFields && chosen.length === 0;

  const run = async () => {
    setBusy(true);
    try {
      await downloadCsv(
        api.forms.exportUrl(
          formId,
          view,
          {
            fields: allFields || fieldsParam.length > 4000 ? undefined : chosen,
            ids: rows === "selected" && canSelected ? selected : undefined,
          },
          format,
        ),
      );
      onOpenChange(false);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const ROW = "flex min-h-10 cursor-pointer items-center gap-3 px-3 py-2 text-sm/5 text-mist transition-colors duration-150 hover:bg-white/[0.03] pointer-coarse:min-h-11";
  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Export</DialogTitle>
          <DialogDescription>
            Download {folder} submissions. CSV opens in Excel, Numbers and Google Sheets; JSON keeps values exactly as stored, with star, archive, lead and source.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!noFields) void run();
          }}
        >
          <fieldset className="min-w-0">
            <legend className="mb-1.5 block text-sm/5 font-[510] text-mist">Format</legend>
            <div className="grid grid-cols-2 divide-x divide-white/[0.06] overflow-hidden rounded-[8px] shadow-card">
              <label className={ROW}>
                <input type="radio" name="export-format" className="size-4 shrink-0 accent-soft-lime" checked={format === "csv"} onChange={() => setFormat("csv")} />
                <span>CSV</span>
              </label>
              <label className={ROW}>
                <input type="radio" name="export-format" className="size-4 shrink-0 accent-soft-lime" checked={format === "json"} onChange={() => setFormat("json")} />
                <span>JSON</span>
              </label>
            </div>
          </fieldset>

          <fieldset className="min-w-0">
            <legend className="mb-1.5 block text-sm/5 font-[510] text-mist">Rows</legend>
            <div className="divide-y divide-white/[0.06] overflow-hidden rounded-[8px] shadow-card">
              <label className={ROW}>
                <input type="radio" name="export-rows" className="size-4 shrink-0 accent-soft-lime" checked={rows === "all"} onChange={() => setRows("all")} />
                <span>All of {folder} (up to 10,000)</span>
              </label>
              <label className={cn(ROW, !canSelected && "cursor-not-allowed text-ash hover:bg-transparent")}>
                <input
                  type="radio"
                  name="export-rows"
                  className="size-4 shrink-0 accent-soft-lime"
                  checked={rows === "selected"}
                  disabled={!canSelected}
                  onChange={() => setRows("selected")}
                />
                <span>
                  {selected.length === 0
                    ? "Selected only (select rows in the list first)"
                    : selected.length > MAX_EXPORT_IDS
                      ? `Selected only (up to ${MAX_EXPORT_IDS} rows)`
                      : `Selected only (${fmtNumber(selected.length)})`}
                </span>
              </label>
            </div>
          </fieldset>

          <fieldset className="min-w-0" aria-describedby="export-fields-hint">
            <legend className="mb-1.5 block text-sm/5 font-[510] text-mist">Fields</legend>
            <div className="overflow-hidden rounded-[8px] shadow-card">
              <label className={ROW}>
                <Checkbox className="shrink-0" checked={allFields} onChange={(e) => setAllFields(e.target.checked)} />
                <span>Every field</span>
              </label>
              {!allFields && (
                <ul className="max-h-56 divide-y divide-white/[0.06] overflow-y-auto overscroll-contain border-t border-white/[0.06]" aria-label="Fields to export">
                  {fields.length === 0 && <li className="px-3 py-2 text-sm text-fog">No fields in the loaded submissions.</li>}
                  {fields.map((f) => (
                    <li key={f}>
                      <label className={ROW}>
                        <Checkbox
                          className="shrink-0"
                          checked={picked.has(f)}
                          onChange={(e) =>
                            setPicked((prev) => {
                              const n = new Set(prev);
                              if (e.target.checked) n.add(f);
                              else n.delete(f);
                              return n;
                            })
                          }
                        />
                        <span className="min-w-0 flex-1 truncate" dir="auto" title={f}>
                          {f}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <p id="export-fields-hint" className="mt-1.5 text-[12.5px] leading-5 text-fog">
              {format === "csv" ? "The ID, date, email and subject columns are always included." : "The ID, date, email, subject, star, archive, lead status and source are always included."}
            </p>
            {noFields && (
              <p role="alert" className="mt-1.5 text-[12.5px] leading-5 text-soft-red">
                Pick at least one field.
              </p>
            )}
          </fieldset>

          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || noFields}>
              <Download aria-hidden="true" /> {busy ? "Preparing…" : format === "csv" ? "Download CSV" : "Download JSON"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
