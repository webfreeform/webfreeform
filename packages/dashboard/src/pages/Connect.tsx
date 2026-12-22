import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertCircle, PlugZap } from "lucide-react";
import { useState } from "react";
import { Link, Navigate, useLocation, useSearchParams } from "react-router";
import { AuthLayout } from "../components/app/AuthLayout";
import { SCOPE_HELP, SCOPE_LABEL } from "../components/apikeys/labels";
import { SwapLabel } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { Skeleton } from "../components/ui/skeleton";
import { api, errorMessage, type ApiScope, type ConnectRequestInfo } from "../lib/api";
import { useSession } from "../lib/auth-client";
import { cn } from "../lib/utils";

const SCOPE_ORDER: ApiScope[] = ["submissions:read", "forms:read", "forms:write", "submissions:write"];
const ROW = "flex min-h-11 items-start gap-3 rounded-[6px] px-3 py-2.5 sm:min-h-10";

function returnsTo(r: ConnectRequestInfo["redirect"]) {
  if (r.kind === "loopback") return { label: "An app on this computer", detail: r.host };
  if (r.kind === "app") return { label: "A desktop app", detail: r.host };
  return { label: r.host, detail: null };
}

function Loading() {
  return (
    <div className="space-y-3" aria-busy="true">
      <span className="sr-only">Loading…</span>
      <Skeleton className="h-6 w-48" />
      <Skeleton className="h-4" />
      <Skeleton className="h-4 w-3/4" />
    </div>
  );
}

/**
 * /connect?request=...: the OAuth consent page for MCP clients (src/server/oauth). The API host's /oauth/authorize
 * sends the browser here. Signed-out users sign in first and come back. Allow and Cancel answer the request
 * once, then the browser goes back to the app with a code (or access_denied). The connection always acts on the
 * user's own workspace; the server enforces that, this page only says so.
 */
/** Scopes the visitor must tick themselves. */
const OPT_IN = new Set<ApiScope>(["forms:write", "submissions:write"]);

export default function Connect() {
  const [params] = useSearchParams();
  const location = useLocation();
  const handle = params.get("request") ?? "";
  const session = useSession();
  const signedIn = !!session.data;
  const req = useQuery({ queryKey: ["oauthRequest", handle], queryFn: () => api.oauth.request(handle), enabled: signedIn && !!handle, retry: false, staleTime: Infinity });
  const info = req.data?.request;
  const [ticked, setTicked] = useState<ApiScope[] | null>(null);
  // Reading is preselected as asked. Writing is always opt-in, even when the app asks for it (most MCP clients
  // ask for every scope the server lists): forms:write can add a webhook that receives every submission.
  const scopes = ticked ?? SCOPE_ORDER.filter((s) => !OPT_IN.has(s) && info?.requestedScopes.includes(s) && info.availableScopes.includes(s));

  const go = (r: { redirectTo: string }) => window.location.assign(r.redirectTo);
  const allow = useMutation({ mutationFn: () => api.oauth.approve(handle, scopes), onSuccess: go });
  const cancel = useMutation({ mutationFn: () => api.oauth.deny(handle), onSuccess: go });

  if (session.isPending) {
    return (
      <AuthLayout>
        <Loading />
      </AuthLayout>
    );
  }
  if (!signedIn) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;

  if (allow.isSuccess || cancel.isSuccess) {
    return (
      <AuthLayout>
        <h1 className="text-xl font-[590] tracking-[-0.012em] text-paper">{allow.isSuccess ? "Access allowed" : "Request cancelled"}</h1>
        <p className="mt-2 text-sm text-fog">Returning you to the app. If nothing happens, you can close this window.</p>
      </AuthLayout>
    );
  }

  if (!handle || req.isError) {
    return (
      <AuthLayout footer={<Link className="text-mist underline-offset-2 hover:text-paper hover:underline" to="/">Go to your dashboard</Link>}>
        <span className="mb-4 flex size-10 items-center justify-center rounded-full bg-white/[0.06] text-mist" aria-hidden="true">
          <AlertCircle className="size-5" />
        </span>
        <h1 className="text-xl font-[590] tracking-[-0.012em] text-paper">This request can&apos;t be used</h1>
        <p className="mt-2 text-sm text-fog" role="alert">
          {handle ? errorMessage(req.error) : "The link is missing its request. Start again from your app."}
        </p>
      </AuthLayout>
    );
  }
  if (!info) {
    return (
      <AuthLayout>
        <Loading />
      </AuthLayout>
    );
  }

  const back = returnsTo(info.redirect);
  const busy = allow.isPending || cancel.isPending;
  const error = allow.error ?? cancel.error;

  return (
    <AuthLayout>
      <span className="mb-4 flex size-10 items-center justify-center rounded-full bg-white/[0.06] text-mist" aria-hidden="true">
        <PlugZap className="size-5" />
      </span>
      <h1 className="text-xl font-[590] tracking-[-0.012em] text-paper">Connect an app</h1>
      <p className="mt-2 text-sm text-fog">
        An app calling itself{" "}
        <strong className="font-[590] break-words text-paper" dir="auto">
          {info.clientName}
        </strong>{" "}
        <span className="ml-0.5 inline-flex translate-y-[-1px] items-center rounded-full border border-white/10 bg-white/[0.04] px-1.5 text-[11px]/4 font-[510] text-fog">
          Unverified
        </span>{" "}
        wants to use your forms through MCP.
      </p>
      {info.redirect.kind === "web" ? (
        <p className="mt-3 rounded-[8px] border border-soft-amber/20 bg-soft-amber/[0.06] px-3 py-2 text-[13px]/5 text-soft-amber">
          After you allow it, access goes to <span className="font-mono font-[590] break-all">{info.redirect.host}</span>. Only continue if you
          started this from that site and trust it.
        </p>
      ) : (
        <p className="mt-2 text-[13px]/5 text-fog">Apps name themselves. Only allow it if you just started this from your own assistant.</p>
      )}

      <dl className="mt-5 divide-y divide-white/[0.06] rounded-[8px] border border-white/[0.08] text-[13px]/5">
        <div className="flex gap-3 px-3 py-2.5">
          <dt className="w-24 shrink-0 text-fog">Workspace</dt>
          <dd className="min-w-0 break-words text-mist" dir="auto">
            {info.workspaceName}
          </dd>
        </div>
        <div className="flex gap-3 px-3 py-2.5">
          <dt className="w-24 shrink-0 text-fog">Returns to</dt>
          <dd className="min-w-0 break-all text-mist">
            {back.label}
            {back.detail && <span className="font-mono text-[12.5px] text-fog"> ({back.detail})</span>}
          </dd>
        </div>
        <div className="flex gap-3 px-3 py-2.5">
          <dt className="w-24 shrink-0 text-fog">Signed in as</dt>
          <dd className="min-w-0 break-all text-mist">{session.data?.user.email}</dd>
        </div>
      </dl>

      <fieldset className="mt-5" disabled={busy}>
        <legend className="mb-1.5 text-sm font-[510] text-mist">Permissions</legend>
        <ul className="-mx-3 space-y-0.5">
          {SCOPE_ORDER.filter((s) => info.availableScopes.includes(s)).map((s) => {
            const always = s === "submissions:read";
            const id = `connect-scope-${s.replace(":", "-")}`;
            return (
              <li key={s}>
                <label
                  htmlFor={id}
                  className={cn(ROW, always ? "cursor-default" : "cursor-pointer hover:bg-white/[0.03] active:bg-white/[0.05]", "transition-colors duration-150 ease-[ease]")}
                >
                  <Checkbox
                    id={id}
                    className="mt-0.5 shrink-0"
                    checked={always || scopes.includes(s)}
                    disabled={always}
                    aria-describedby={`${id}-desc`}
                    onChange={(e) => setTicked(e.target.checked ? [...scopes, s] : scopes.filter((x) => x !== s))}
                  />
                  <span className="min-w-0">
                    <span className="block text-sm/5 font-[510] text-mist">
                      {SCOPE_LABEL[s]}
                      {always && <span className="font-normal text-fog"> (always on)</span>}
                    </span>
                    <span id={`${id}-desc`} className="block text-[13px]/5 text-fog">
                      {s === "submissions:write" ? "Add submissions to your forms. Spam checks and your monthly limit still apply." : SCOPE_HELP[s]}
                      {s === "submissions:write" && info.requestedScopes.includes(s) && " The app asked for this."}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      </fieldset>

      {!info.canApprove && <p className="mt-4 text-sm text-fog">Your plan doesn&apos;t include the API, so you can&apos;t connect apps.</p>}
      {error && (
        <p role="alert" className="mt-4 rounded-[8px] bg-soft-red/[0.08] p-3 text-sm text-soft-red">
          {errorMessage(error)}
        </p>
      )}

      <div className="mt-6 flex flex-wrap gap-2">
        <Button onClick={() => allow.mutate()} disabled={busy || !info.canApprove}>
          <SwapLabel labels={["Allow", "Allowing…"]} active={allow.isPending ? 1 : 0} />
        </Button>
        <Button variant="secondary" onClick={() => cancel.mutate()} disabled={busy}>
          Cancel
        </Button>
      </div>
      <p className="mt-4 text-[13px]/5 text-fog">You can disconnect it at any time under Account, API keys.</p>
    </AuthLayout>
  );
}
