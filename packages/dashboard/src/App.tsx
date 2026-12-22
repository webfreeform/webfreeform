import { useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect } from "react";
import { Navigate, Route, Routes, useLocation, useParams } from "react-router";
import { AppShell } from "./components/app/AppShell";
import { ErrorCard } from "./components/app/States";
import { Skeleton } from "./components/ui/skeleton";
import { ApiError, api } from "./lib/api";
import { useSession } from "./lib/auth-client";
import { qk, useMe } from "./lib/queries";
import { setDisplayTimeZone } from "./lib/utils";
import { syncStoredWorkspace } from "./lib/workspace";
import Login from "./pages/Login";
import NotFound from "./pages/NotFound";

// Route-level code splitting: the login screen loads first; dashboard pages load on demand.
const AuthCallback = lazy(() => import("./pages/AuthCallback"));
const Dashboard = lazy(() => import("./pages/Dashboard"));
const Forms = lazy(() => import("./pages/Forms"));
const Mcp = lazy(() => import("./pages/Mcp"));
const AdminUsers = lazy(() => import("./pages/AdminUsers"));
const FormLayout = lazy(() => import("./pages/form/FormLayout"));
const SetupTab = lazy(() => import("./pages/form/SetupTab"));
const SettingsTab = lazy(() => import("./pages/form/SettingsTab"));
const SubmissionsTab = lazy(() => import("./pages/form/SubmissionsTab"));
const IntegrationsTab = lazy(() => import("./pages/form/IntegrationsTab"));
const AccountLayout = lazy(() => import("./pages/account/AccountLayout"));
const Profile = lazy(() => import("./pages/account/Profile"));
const Emails = lazy(() => import("./pages/Emails"));
const Team = lazy(() => import("./pages/account/Team"));
const Billing = lazy(() => import("./pages/account/Billing"));
const ApiKeys = lazy(() => import("./pages/account/ApiKeys"));
const Preferences = lazy(() => import("./pages/account/Preferences"));
const Security = lazy(() => import("./pages/account/Security"));
const AcceptInvite = lazy(() => import("./pages/account/AcceptInvite"));
const RestoreAccount = lazy(() => import("./pages/account/RestoreAccount"));
const RecipientConfirm = lazy(() => import("./pages/RecipientConfirm"));
const Unsubscribe = lazy(() => import("./pages/Unsubscribe"));
const Connect = lazy(() => import("./pages/Connect"));

function FullPageLoading() {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-void" aria-busy="true">
      <span className="sr-only">Loading…</span>
      <div className="w-64 space-y-3">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-4" />
        <Skeleton className="h-4 w-3/4" />
      </div>
    </div>
  );
}

/**
 * Signed-in area. /me, preferences and the sidebar data all start at once, without waiting for Better Auth's
 * session: the cookie goes with every request, and /me answers 401 when signed out, which sends the user to /login.
 */
function RequireAuth() {
  // Not awaited. Better Auth's get-session call still runs because it renews the session cookie once a day.
  useSession();
  const location = useLocation();
  const me = useMe();
  const qc = useQueryClient();
  // Preferences load alongside /me: the time zone has to be set before the first date is drawn.
  const prefs = useQuery({ queryKey: qk.preferences, queryFn: api.preferences.get, retry: false, staleTime: 60_000 });
  // Start the sidebar's data alongside /me, so the shell's first paint already has the forms tree (shift audit P1-1a).
  // prefetchQuery never retries, so a signed-out visitor costs one 401 each.
  useEffect(() => {
    void qc.prefetchQuery({ queryKey: qk.forms, queryFn: api.forms.list });
    void qc.prefetchQuery({ queryKey: qk.emails, queryFn: api.emails.list });
  }, [qc]);
  // Team workspaces: forget a stored workspace the server no longer honours (removed from the team).
  useEffect(() => {
    if (me.data) syncStoredWorkspace(me.data);
  }, [me.data]);
  const toLogin = <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;

  if (me.isLoading) return <FullPageLoading />;
  if (me.error instanceof ApiError && me.error.status === 401) return toLogin;
  // 410: the account is waiting for deletion. Signing in again lets the user restore it.
  if (me.error instanceof ApiError && me.error.status === 410) return <RestoreAccount message={me.error.message} />;
  if (me.isError || !me.data)
    return (
      <div className="mx-auto max-w-md p-6">
        <ErrorCard error={me.error} retry={() => me.refetch()} />
      </div>
    );
  if (prefs.isLoading) return <FullPageLoading />;
  const tz = prefs.data?.preferences.timezone ?? null;
  setDisplayTimeZone(tz);
  // A new time zone remounts the shell so every date on screen is drawn again in that zone.
  return <AppShell key={tz ?? "browser"} me={me.data} />;
}

/** Old tab names (/forms/:id/<old>) and bare /forms/:id land on the new section pages. */
const OLD_FORM_TABS: Record<string, string> = { setup: "setup", settings: "settings", submissions: "submissions", integrations: "integrations", inbox: "submissions", spam: "submissions", code: "setup" };
function FormRedirect() {
  const { id = "", tab } = useParams();
  return <Navigate to={`/forms/${id}/${(tab && OLD_FORM_TABS[tab]) || "setup"}`} replace />;
}

export default function App() {
  return (
    <Suspense fallback={<FullPageLoading />}>
    <Routes>
      <Route path="/login" element={<Login mode="login" />} />
      <Route path="/signup" element={<Login mode="signup" />} />
      <Route path="/auth/callback" element={<AuthCallback />} />
      <Route path="/r/:token" element={<RecipientConfirm />} />
      <Route path="/u/:token" element={<Unsubscribe />} />
      {/* MCP OAuth consent: its own sign-in check, outside the app shell. */}
      <Route path="/connect" element={<Connect />} />
      <Route element={<RequireAuth />}>
        <Route index element={<Dashboard />} />
        <Route path="/forms" element={<Forms />} />
        <Route path="/ai" element={<Mcp />} />
        <Route path="/admin/users" element={<AdminUsers />} />
        <Route path="/invite/:token" element={<AcceptInvite />} />
        <Route path="/forms/:id" element={<FormLayout />}>
          <Route index element={<FormRedirect />} />
          <Route path="setup" element={<SetupTab />} />
          <Route path="settings" element={<SettingsTab />} />
          <Route path="submissions" element={<SubmissionsTab />} />
          <Route path="integrations" element={<IntegrationsTab />} />
          <Route path=":tab" element={<FormRedirect />} />
        </Route>
        <Route path="/account" element={<AccountLayout />}>
          <Route index element={<Navigate to="/account/profile" replace />} />
          <Route path="profile" element={<Profile />} />
          <Route path="emails" element={<Emails />} />
          <Route path="team" element={<Team />} />
          <Route path="billing" element={<Billing />} />
          <Route path="api-keys" element={<ApiKeys />} />
          <Route path="preferences" element={<Preferences />} />
          <Route path="security" element={<Security />} />
          <Route path="*" element={<Navigate to="/account/profile" replace />} />
        </Route>
        <Route path="/emails" element={<Navigate to="/account/emails" replace />} />
        <Route path="/billing" element={<Navigate to="/account/billing" replace />} />
        <Route path="/app/*" element={<Navigate to="/" replace />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
    </Suspense>
  );
}
