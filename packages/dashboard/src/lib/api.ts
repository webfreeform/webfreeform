/**
 * Typed fetch wrapper for the dashboard API (src/server/app/router.ts).
 * Response shapes come from src/server/app/types.ts, which the server functions are annotated with,
 * so client and server share one definition. (The Hono RPC client was not used: importing the router type
 * pulls Worker-only globals into this tsconfig.)
 */
import type {
  ApiFail,
  ApiKeyCreated,
  ApiKeyInfo,
  ApiScope,
  AppConfig,
  ConnectedApp,
  ConnectRequestInfo,
  DeliveryPage,
  DeliveryRecord,
  GoogleConnectStart,
  GooglePickerConfig,
  IntegrationConfigInput,
  IntegrationCreated,
  IntegrationsData,
  IntegrationSummary,
  Preferences,
  SuppressionEntry,
  TeamData,
  TeamInvite,
  TeamRole,
  TelegramLinkStart,
  DashboardData,
  FormDetail,
  FormSummary,
  DeletedFormSummary,
  FormUsage,
  FormSitesData,
  AdminUser,
  RestoreFormResult,
  LinkedEmail,
  EmailFormsData,
  BulkEmailFormsResult,
  LoginTokenInfo,
  MeData,
  BillingState,
  SubscriptionView,
  RecipientTokenInfo,
  SettingsPatch,
  SheetsFormatInput,
  SubmissionDetail,
  SubmissionNote,
  SubmissionPage,
  FormInsights,
  InboxShow,
  LeadStatus,
} from "../../../../src/server/app/types";

export type * from "../../../../src/server/app/types";
export { LEAD_STATUSES, RETENTION_OPTIONS } from "../../../../src/server/app/types";
// W1-D notification rules (routing conditions, daily digest, custom HTML template).
export {
  CONDITION_LIMITS,
  CONDITION_OPS,
  CONDITION_OPS_WITH_VALUE,
  CUSTOM_TEMPLATE_MAX_BYTES,
  RECIPIENT_FREQUENCIES,
} from "../../../../src/server/app/types";
export {
  API_SCOPES,
  EMAIL_TEMPLATES,
  INTEGRATION_TYPES,
  SPAM_LEVELS,
  TEAM_ROLES,
} from "../../../../src/server/app/features";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public field?: string,
  ) {
    super(message);
  }
}

type Ok<T> = { ok: true } & T;

/** W1-C list filters (src/server/app/routes/inbox.ts listFilterQuery). */
export interface SubmissionFilters {
  show?: InboxShow;
  from?: number;
  to?: number;
  field?: string;
  fieldQ?: string;
  lead?: LeadStatus | "none";
  assignee?: string;
}

/** localStorage key for the workspace a new tab opens in (an owner id). Empty = the user's own workspace. */
const WORKSPACE_STORAGE_KEY = "wff.workspace";
/**
 * The workspace this tab works in, or null for the user's own. Read from storage once: when another tab switches, this
 * one must keep saving to the workspace it shows.
 */
let workspaceId: string | null = (() => {
  try {
    return localStorage.getItem(WORKSPACE_STORAGE_KEY);
  } catch {
    return null;
  }
})();
export const currentWorkspaceId = () => workspaceId;
export function setWorkspaceId(ownerId: string | null) {
  workspaceId = ownerId;
  try {
    if (ownerId) localStorage.setItem(WORKSPACE_STORAGE_KEY, ownerId);
    else localStorage.removeItem(WORKSPACE_STORAGE_KEY);
  } catch {
    /* private mode: only this tab remembers */
  }
}

/** The server takes 100 ids a call: a longer selection goes in several, one after the other. Returns the total. */
async function perHundred(ids: string[], send: (part: string[]) => Promise<number>) {
  let total = 0;
  for (let i = 0; i < ids.length; i += 100) total += await send(ids.slice(i, i + 100));
  return total;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<Ok<T>> {
  const headers: Record<string, string> = { Accept: "application/json", "X-Requested-With": "fetch" };
  // Team support (WP6): the workspace the user picked. The server checks membership and ignores unknown ids.
  const workspace = currentWorkspaceId();
  if (workspace) headers["X-Workspace-Id"] = workspace;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
  } catch {
    throw new ApiError(0, "Could not reach the server. Check your connection and try again.");
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON body */
  }
  if (!res.ok || !data || (data as { ok?: boolean }).ok !== true) {
    const fail = (data ?? {}) as Partial<ApiFail>;
    throw new ApiError(res.status, fail.error ?? `Request failed (${res.status}).`, fail.field);
  }
  return data as Ok<T>;
}

const q = (params: Record<string, string | undefined>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) s.set(k, v);
  const str = s.toString();
  return str ? `?${str}` : "";
};
const enc = encodeURIComponent;

export const api = {
  config: () => call<AppConfig>("GET", "/api/app/config"),
  auth: {
    /** Read-only look at a sign-in link (does not use it up). Sign-in itself goes through authClient. */
    peek: (token: string) => call<{ token: LoginTokenInfo | null }>("POST", "/api/auth/peek", { token }),
    devLatestLink: (email: string) =>
      call<{ link: { url: string; sentAt: number } | null }>("GET", `/api/auth/dev/latest-link${q({ email })}`),
    recipientPeek: (token: string) => call<{ token: RecipientTokenInfo | null }>("POST", "/api/auth/recipient/peek", { token }),
    recipientConfirm: (token: string) => call<{ email: string }>("POST", "/api/auth/recipient/confirm", { token }),
  },
  me: () => call<MeData>("GET", "/api/app/me"),
  dashboard: () => call<DashboardData>("GET", "/api/app/dashboard"),
  account: {
    update: (name: string | null) => call<object>("PATCH", "/api/app/account", { name }),
    remove: (confirmEmail: string) => call<object>("POST", "/api/app/account/delete", { confirmEmail }),
    restore: () => call<object>("POST", "/api/app/account/restore"),
  },
  forms: {
    list: () => call<{ forms: FormSummary[] }>("GET", "/api/app/forms"),
    create: (input: { name: string; website?: string; recipientIds: string[] }) =>
      call<{ form: { id: string; accessKey: string } }>("POST", "/api/app/forms", input),
    get: (id: string) => call<{ form: FormDetail }>("GET", `/api/app/forms/${enc(id)}`),
    updateSettings: (id: string, patch: SettingsPatch) => call<{ form: FormDetail }>("PATCH", `/api/app/forms/${enc(id)}/settings`, patch),
    duplicate: (id: string) => call<{ form: { id: string; accessKey: string } }>("POST", `/api/app/forms/${enc(id)}/duplicate`),
    setPaused: (id: string, paused: boolean) => call<object>("PUT", `/api/app/forms/${enc(id)}/status`, { paused }),
    remove: (id: string) => call<object>("DELETE", `/api/app/forms/${enc(id)}`),
    /** Forms deleted in the last 30 days, which can still be restored with the same access key. */
    deleted: () => call<{ forms: DeletedFormSummary[] }>("GET", "/api/app/forms/deleted"),
    restore: (id: string) => call<{ form: RestoreFormResult }>("POST", `/api/app/forms/${enc(id)}/restore`),
    /** For the delete box: recent submissions and where they came from. */
    usage: (id: string) => call<{ usage: FormUsage }>("GET", `/api/app/forms/${enc(id)}/usage`),
    /** Which websites the form is used on; allow = add to the allowed domains, review = "It's mine" / "Ignore". */
    sites: (id: string) => call<FormSitesData>("GET", `/api/app/forms/${enc(id)}/sites`),
    siteAction: (id: string, host: string, action: "allow" | "review") => call<FormSitesData>("POST", `/api/app/forms/${enc(id)}/sites`, { host, action }),
    /** fields / ids: optional subsets (export of selected fields and rows). CSV or JSON (same rules). */
    exportUrl: (id: string, view: "inbox" | "spam", opts: { fields?: string[]; ids?: string[] } = {}, format: "csv" | "json" = "csv") =>
      `/api/app/forms/${enc(id)}/export.${format}${q({ view, fields: opts.fields?.join(","), ids: opts.ids?.join(",") })}`,
    /** W1-C Insights card. tz: minutes east of UTC. */
    insights: (id: string, tz: number) => call<{ insights: FormInsights }>("GET", `/api/app/forms/${enc(id)}/insights${q({ tz: String(tz) })}`),
    reorder: (ids: string[]) => call<object>("PUT", "/api/app/forms/order", { ids }),
  },
  /** Only for the person who runs this instance; anyone else gets a 404. */
  admin: {
    users: () => call<{ users: AdminUser[]; total: number }>("GET", "/api/app/admin/users"),
  },
  submissions: {
    list: (formId: string, p: { view: "inbox" | "spam"; cursor?: string; q?: string } & SubmissionFilters) =>
      call<SubmissionPage>(
        "GET",
        `/api/app/forms/${enc(formId)}/submissions${q({ ...p, from: p.from === undefined ? undefined : String(p.from), to: p.to === undefined ? undefined : String(p.to) })}`,
      ),
    /** W1-C: star, archive, read flags for up to 100 submissions. */
    flags: async (formId: string, all: string[], patch: { starred?: boolean; archived?: boolean; read?: boolean }) => ({
      changed: await perHundred(all, async (ids) => (await call<{ changed: number }>("POST", `/api/app/forms/${enc(formId)}/submissions/flags`, { ids, ...patch })).changed),
    }),
    /** W1-C: edit field values and/or lead tracking. */
    update: (
      formId: string,
      id: string,
      patch: { fields?: Record<string, string>; leadStatus?: LeadStatus | null; assigneeUserId?: string | null; followUpAt?: string | null },
    ) => call<{ changedFields: string[] }>("PATCH", `/api/app/forms/${enc(formId)}/submissions/${enc(id)}`, patch),
    addNote: (formId: string, id: string, body: string) =>
      call<{ note: SubmissionNote }>("POST", `/api/app/forms/${enc(formId)}/submissions/${enc(id)}/notes`, { body }),
    removeNote: (formId: string, id: string, noteId: string) =>
      call<object>("DELETE", `/api/app/forms/${enc(formId)}/submissions/${enc(id)}/notes/${enc(noteId)}`),
    get: (formId: string, id: string) => call<{ submission: SubmissionDetail }>("GET", `/api/app/forms/${enc(formId)}/submissions/${enc(id)}`),
    markSpam: async (formId: string, all: string[], spam: boolean) => ({
      changed: await perHundred(all, async (ids) => (await call<{ changed: number }>("POST", `/api/app/forms/${enc(formId)}/submissions/mark-spam`, { ids, spam })).changed),
    }),
    remove: async (formId: string, all: string[]) => ({
      deleted: await perHundred(all, async (ids) => (await call<{ deleted: number }>("POST", `/api/app/forms/${enc(formId)}/submissions/delete`, { ids })).deleted),
    }),
    /** Same-origin link that redirects to a fresh signed download URL. */
    fileUrl: (formId: string, submissionId: string, uploadId: string) =>
      `/api/app/forms/${enc(formId)}/submissions/${enc(submissionId)}/files/${enc(uploadId)}`,
  },
  integrations: {
    list: (formId: string) => call<IntegrationsData>("GET", `/api/app/forms/${enc(formId)}/integrations`),
    create: (formId: string, input: IntegrationConfigInput & { name?: string }) =>
      call<IntegrationCreated>("POST", `/api/app/forms/${enc(formId)}/integrations`, input),
    update: (formId: string, id: string, patch: { enabled?: boolean; name?: string | null; url?: string; sheetName?: string; format?: Partial<SheetsFormatInput> }) =>
      call<{ integration: IntegrationSummary }>("PATCH", `/api/app/forms/${enc(formId)}/integrations/${enc(id)}`, patch),
    remove: (formId: string, id: string) => call<object>("DELETE", `/api/app/forms/${enc(formId)}/integrations/${enc(id)}`),
    test: (formId: string, id: string) => call<{ delivery: DeliveryRecord }>("POST", `/api/app/forms/${enc(formId)}/integrations/${enc(id)}/test`),
    rotateSecret: (formId: string, id: string) =>
      call<{ signingSecret: string }>("POST", `/api/app/forms/${enc(formId)}/integrations/${enc(id)}/rotate-secret`),
    deliveries: (formId: string, p: { cursor?: string; integrationId?: string } = {}) =>
      call<DeliveryPage>("GET", `/api/app/forms/${enc(formId)}/deliveries${q(p)}`),
    telegramLink: (formId: string) => call<TelegramLinkStart>("POST", `/api/app/forms/${enc(formId)}/integrations/telegram/link`),
    telegramVerify: (formId: string, chat: string, code: string) =>
      call<{ integration: IntegrationSummary }>("POST", `/api/app/forms/${enc(formId)}/integrations/telegram/verify`, { chat, code }),
    googleStart: (formId: string) => call<GoogleConnectStart>("POST", `/api/app/forms/${enc(formId)}/integrations/google/start`),
    googlePicker: (formId: string, id: string) =>
      call<GooglePickerConfig>("GET", `/api/app/forms/${enc(formId)}/integrations/${enc(id)}/google/picker`),
    googleCreateSheet: (formId: string, id: string, input: { title: string; format?: Partial<SheetsFormatInput> }) =>
      call<IntegrationCreated>("POST", `/api/app/forms/${enc(formId)}/integrations/${enc(id)}/google/create-sheet`, input),
    /** A spreadsheet picked in Google Drive: rows go to its own new "Submissions" tab. Works for a new or a working connection. */
    googleUseSheet: (formId: string, id: string, input: { spreadsheetId: string; format?: Partial<SheetsFormatInput> }) =>
      call<{ integration: IntegrationSummary }>("POST", `/api/app/forms/${enc(formId)}/integrations/${enc(id)}/google/use-sheet`, input),
  },
  apiKeys: {
    list: () => call<{ apiKeys: ApiKeyInfo[]; maxKeys: number }>("GET", "/api/app/api-keys"),
    create: (input: { name: string; scopes: ApiScope[]; formIds?: string[] | null; expiresInDays?: number | null }) =>
      call<ApiKeyCreated>("POST", "/api/app/api-keys", input),
    revoke: (id: string) => call<object>("DELETE", `/api/app/api-keys/${enc(id)}`),
  },
  /** MCP OAuth: the consent page and the "Connected apps" list (src/server/app/routes/oauth.ts). */
  oauth: {
    request: (handle: string) => call<{ request: ConnectRequestInfo }>("GET", `/api/app/oauth/requests/${enc(handle)}`),
    approve: (handle: string, scopes: ApiScope[]) => call<{ redirectTo: string }>("POST", `/api/app/oauth/requests/${enc(handle)}/approve`, { scopes }),
    deny: (handle: string) => call<{ redirectTo: string }>("POST", `/api/app/oauth/requests/${enc(handle)}/deny`),
  },
  /** Paid plans through Dodo Payments (src/server/app/routes/billing.ts). */
  billing: {
    get: () => call<BillingState>("GET", "/api/app/billing"),
    checkout: (plan: "pro" | "agency", interval: "month" | "year") =>
      call<{ url?: string; changed?: true }>("POST", "/api/app/billing/checkout", { plan, interval }),
    portal: () => call<{ url: string }>("POST", "/api/app/billing/portal"),
    renewal: (keepGoing: boolean) => call<{ subscription: SubscriptionView }>("POST", "/api/app/billing/renewal", { keepGoing }),
    sync: (subscriptionId: string) => call<{ subscription: SubscriptionView | null }>("POST", "/api/app/billing/sync", { subscriptionId }),
  },
  connectedApps: {
    list: () => call<{ apps: ConnectedApp[] }>("GET", "/api/app/connected-apps"),
    disconnect: (id: string) => call<object>("DELETE", `/api/app/connected-apps/${enc(id)}`),
  },
  preferences: {
    get: () => call<{ preferences: Preferences }>("GET", "/api/app/preferences"),
    update: (patch: Partial<Preferences>) => call<{ preferences: Preferences }>("PATCH", "/api/app/preferences", patch),
  },
  team: {
    get: () => call<TeamData>("GET", "/api/app/team"),
    rename: (workspaceName: string) => call<object>("PATCH", "/api/app/team", { workspaceName }),
    invite: (email: string, role: Exclude<TeamRole, "owner">) => call<{ invite: TeamInvite }>("POST", "/api/app/team/invites", { email, role }),
    revokeInvite: (id: string) => call<object>("DELETE", `/api/app/team/invites/${enc(id)}`),
    setRole: (userId: string, role: Exclude<TeamRole, "owner">) => call<object>("PATCH", `/api/app/team/members/${enc(userId)}`, { role }),
    removeMember: (userId: string) => call<object>("DELETE", `/api/app/team/members/${enc(userId)}`),
    acceptInvite: (token: string) => call<{ ownerId: string }>("POST", "/api/app/team/invites/accept", { token }),
  },
  suppressions: {
    list: () => call<{ entries: SuppressionEntry[] }>("GET", "/api/app/suppressions"),
  },
  emails: {
    list: () => call<{ emails: LinkedEmail[] }>("GET", "/api/app/emails"),
    add: (email: string) => call<{ id: string }>("POST", "/api/app/emails", { email }),
    resend: (id: string) => call<object>("POST", `/api/app/emails/${enc(id)}/resend`),
    remove: (id: string) => call<object>("DELETE", `/api/app/emails/${enc(id)}`),
    forms: (id: string) => call<EmailFormsData>("GET", `/api/app/emails/${enc(id)}/forms`),
    setForms: (id: string, body: { add: string[]; remove: string[] }) =>
      call<BulkEmailFormsResult>("POST", `/api/app/emails/${enc(id)}/forms`, body),
  },
};

export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");
