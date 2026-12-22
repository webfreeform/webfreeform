import { infiniteQueryOptions, keepPreviousData, useQuery, useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import { api, type FormSummary, type SubmissionFilters, type SubmissionListItem, type SubmissionPage } from "./api";

export const qk = {
  me: ["me"] as const,
  dashboard: ["dashboard"] as const,
  forms: ["forms"] as const,
  // Under "forms", so every invalidation of the forms list refreshes it too.
  deletedForms: ["forms", "deleted"] as const,
  formUsage: (id: string) => ["form", id, "usage"] as const,
  formSites: (id: string) => ["form", id, "sites"] as const,
  form: (id: string) => ["form", id] as const,
  submissions: (formId: string) => ["submissions", formId] as const,
  submission: (formId: string, id: string) => ["submission", formId, id] as const,
  insights: (formId: string) => ["insights", formId] as const,
  emails: ["emails"] as const,
  // Under "emails", so every change to the linked emails refreshes it too.
  emailForms: (id: string) => ["emails", id, "forms"] as const,
  // Feature-parity phase (docs/plan/11-feature-parity.md)
  integrations: (formId: string) => ["integrations", formId] as const,
  deliveries: (formId: string, integrationId?: string) => ["deliveries", formId, integrationId ?? "all"] as const,
  apiKeys: ["apiKeys"] as const,
  connectedApps: ["connectedApps"] as const,
  billing: ["billing"] as const,
  preferences: ["preferences"] as const,
  team: ["team"] as const,
  suppressions: ["suppressions"] as const,
  adminUsers: ["adminUsers"] as const,
};

export type SubmissionView = "inbox" | "spam";
export type SubmissionPages = InfiniteData<SubmissionPage, string>;

/**
 * One definition of the submissions list query, shared by the Submissions tab and every prefetch
 * (FormLayout, form hover) so they hit the same cache entry. `keepPreviousData`: switching Inbox/Spam or
 * searching keeps the old list on screen (dimmed) instead of blanking it.
 */
export const submissionsQuery = (formId: string, view: SubmissionView, q = "", filters: SubmissionFilters = {}) =>
  infiniteQueryOptions({
    // Filters only in the key when set, so the default inbox shares its cache entry with every prefetch.
    queryKey: [...qk.submissions(formId), view, q, ...(hasFilters(filters) ? [filters] : [])] as const,
    queryFn: ({ pageParam }) => api.submissions.list(formId, { ...filters, view, cursor: pageParam || undefined, q: q || undefined }),
    initialPageParam: "",
    getNextPageParam: (last: SubmissionPage) => last.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });

export const hasFilters = (f: SubmissionFilters) => Object.values(f).some((v) => v !== undefined && v !== "" && v !== "all");

/** Update every cached list page of a form (all views and searches) without refetching. */
export function mapCachedSubmissions(qc: QueryClient, formId: string, fn: (items: SubmissionListItem[]) => SubmissionListItem[]) {
  qc.setQueriesData<SubmissionPages>({ queryKey: qk.submissions(formId) }, (d) =>
    d ? { ...d, pages: d.pages.map((p) => ({ ...p, items: fn(p.items) })) } : d,
  );
}

/** Lazy tab chunks of the form pages; preloading them removes the chunk step from the load waterfall. */
export const preloadFormTabs = () => {
  void import("../pages/form/SubmissionsTab");
  void import("../pages/form/SetupTab");
  void import("../pages/form/SettingsTab");
  void import("../pages/form/IntegrationsTab");
};

export const useMe = () => useQuery({ queryKey: qk.me, queryFn: api.me, retry: false, staleTime: 30_000 });
export const useEmails = () => useQuery({ queryKey: qk.emails, queryFn: api.emails.list });
export const useForms = () => useQuery({ queryKey: qk.forms, queryFn: api.forms.list });
export const useDeletedForms = (enabled = true) => useQuery({ queryKey: qk.deletedForms, queryFn: api.forms.deleted, enabled });
/** Warm a form's cache (detail, inbox list, tab chunks) on hover/focus so its pages open without a loading state. */
export const usePrefetchForm = () => {
  const qc = useQueryClient();
  return (id: string) => {
    void qc.prefetchQuery({ queryKey: qk.form(id), queryFn: () => api.forms.get(id), staleTime: 15_000 });
    void qc.prefetchInfiniteQuery(submissionsQuery(id, "inbox"));
    preloadFormTabs();
  };
};
export const useForm = (id: string) => useQuery({ queryKey: qk.form(id), queryFn: () => api.forms.get(id), enabled: !!id });

/** The cached forms-list row for a form, so a form page can show its name/status before the detail loads. */
export const useFormSummary = (id: string): FormSummary | undefined => {
  const qc = useQueryClient();
  return qc.getQueryData<{ forms: FormSummary[] }>(qk.forms)?.forms.find((f) => f.id === id);
};

/** First day of next month (UTC), when the monthly usage counter resets. */
export function usageResetDate(month: string) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y!, m!, 1));
}
