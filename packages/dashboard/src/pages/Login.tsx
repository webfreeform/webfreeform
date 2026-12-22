import { useMutation, useQuery } from "@tanstack/react-query";
import { authClient, useSession } from "../lib/auth-client";
import { ArrowLeft, MailCheck } from "lucide-react";
import { useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router";
import { AuthLayout } from "../components/app/AuthLayout";
import { SpamHint } from "../components/app/SpamHint";
import { SwapLabel } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Field } from "../components/ui/label";
import { Skeleton } from "../components/ui/skeleton";
import { api } from "../lib/api";
import { safeNext } from "../lib/utils";
import { setSignupOptIn, subscribe } from "../lib/newsletter";
import { siteUrl } from "../lib/site";

/** Focusing the field on a phone would open the keyboard over the page before the owner has read it. */
const finePointer = !window.matchMedia("(pointer: coarse)").matches;

/** One magic-link flow for sign-in and sign-up; only the copy differs. */
export default function LoginPage({ mode: routeMode }: { mode: "login" | "signup" }) {
  const [params] = useSearchParams();
  const nextParam = params.get("next");
  const next = nextParam ? safeNext(nextParam) : undefined;
  // The marketing site links to /login?signup=1; /signup works too.
  const mode = routeMode === "signup" || params.get("signup") === "1" ? "signup" : "login";
  const session = useSession();
  const config = useQuery({ queryKey: ["config"], queryFn: api.config, staleTime: Infinity });
  const [email, setEmail] = useState("");
  // Sign-up only: "Email me about new tools", never ticked by default.
  const [optIn, setOptIn] = useState(false);

  const send = useMutation({
    mutationFn: async (addr: string) => {
      const { error } = await authClient.signIn.magicLink({ email: addr.trim(), callbackURL: next ?? "/" });
      if (error) throw new Error(error.status === 429 ? (error.message ?? "Too many requests. Wait a while and try again.") : (error.message ?? "We could not send the link. Try again."));
    },
    onSuccess: (_r, addr) => {
      if (mode === "signup" && optIn) {
        // The typed address goes on the list now (MailCheap asks it to confirm); the Dashboard card stays hidden.
        setSignupOptIn("sent");
        void subscribe(addr.trim(), "checkout");
      }
    },
  });
  const sentTo = send.isSuccess ? send.variables.trim().toLowerCase() : null;
  const google = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.signIn.social({
        provider: "google",
        callbackURL: `${window.location.origin}${next ?? "/"}`,
        errorCallbackURL: `${window.location.origin}/login?error=google`,
      });
      if (error) throw new Error(error.message ?? "Google sign-in failed.");
    },
  });

  // Wait for the session check before drawing the form, so a signed-in visitor doesn't see "Sign in" flash
  // before the redirect. The placeholder has the form's shape to keep the card from jumping.
  if (session.isPending) return <LoginPending />;
  if (session.data) return <Navigate to={next ?? "/"} replace />;

  const signup = mode === "signup";
  // Reserve the Google block while /config loads so the email field doesn't jump ~52px when it arrives
  // (shift audit P1-2). Production has Google on, so the reserved block is usually the final one.
  const showGoogle = config.isLoading || !!config.data?.googleEnabled;
  const fieldError = send.error ? send.error.message : null;
  const googleError = google.error?.message ?? (params.get("error") ? "Sign-in did not complete. Try again." : null);

  if (sentTo) {
    return (
      <AuthLayout>
        <div className="flex flex-col items-center text-center">
          <div className="mb-4 flex size-12 items-center justify-center rounded-[8px] bg-white/[0.04] text-mist shadow-card">
            <MailCheck className="size-6" aria-hidden="true" />
          </div>
          <h1 className="text-xl font-[590] tracking-[-0.012em] text-paper">Check your email</h1>
          <p className="mt-2 text-sm text-fog" role="status">
            If <strong className="text-paper [overflow-wrap:anywhere]" dir="auto">{sentTo}</strong> can sign in, a link is on its way. It works once and expires in 15 minutes.
          </p>
          <SpamHint className="mt-4" />
          {config.data?.dev && <DevInboxHelper email={sentTo} />}
          <Button variant="ghost" className="mt-6" onClick={() => send.reset()}>
            <ArrowLeft aria-hidden="true" /> Use a different email
          </Button>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout
      footer={
        signup ? (
          <>
            Already have an account?{" "}
            <Link className="text-mist underline-offset-2 hover:text-paper hover:underline" to={`/login${next ? `?next=${encodeURIComponent(next)}` : ""}`}>
              Sign in
            </Link>
          </>
        ) : (
          <>
            New here?{" "}
            <Link className="text-mist underline-offset-2 hover:text-paper hover:underline" to={`/login?signup=1${next ? `&next=${encodeURIComponent(next)}` : ""}`}>
              Create a free account
            </Link>
          </>
        )
      }
    >
      <h1 className="text-xl font-[590] tracking-[-0.012em] text-paper">{signup ? "Create your free account" : "Sign in"}</h1>
      <p className="mt-1.5 text-sm text-fog">
        {signup
          ? "Enter your email and we will send you a link. No password to remember. Your first form is ready as soon as you click it."
          : "Enter your email and we will send you a one-time sign-in link."}
      </p>
      {showGoogle && (
        <>
          <Button
            type="button"
            variant="secondary"
            size="lg"
            className="mt-6 w-full"
            disabled={google.isPending || !config.data?.googleEnabled}
            aria-busy={config.isLoading || undefined}
            onClick={() => {
              // Google sign-up: no email yet, so subscribe the account's email right after sign-in.
              if (mode === "signup") setSignupOptIn(optIn ? "pending" : null);
              google.mutate();
            }}
          >
            <GoogleIcon /> Continue with Google
          </Button>
          <div className="my-5 flex items-center gap-3 text-[12.5px]/4 text-fog" aria-hidden="true">
            <span className="h-px flex-1 bg-white/[0.08]" /> or use email <span className="h-px flex-1 bg-white/[0.08]" />
          </div>
        </>
      )}
      {googleError && (
        <p role="alert" className="mt-4 rounded-[8px] bg-soft-red/[0.08] p-3 text-sm text-soft-red">
          {googleError}
        </p>
      )}
      <form
        className={showGoogle ? "space-y-4" : "mt-6 space-y-4"}
        onSubmit={(e) => {
          e.preventDefault();
          send.mutate(email);
        }}
      >
        <Field id="email" label="Email address" error={fieldError}>
          <Input
            id="email"
            type="email"
            name="email"
            autoComplete="email"
            inputMode="email"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="send"
            required
            autoFocus={finePointer}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={fieldError ? "email-error" : undefined}
            placeholder="you@example.com"
          />
        </Field>
        {signup && (
          <label className="flex cursor-pointer items-start gap-2.5 text-[13px]/5 text-fog">
            <input
              type="checkbox"
              name="newsletter"
              checked={optIn}
              onChange={(e) => setOptIn(e.target.checked)}
              className="mt-0.5 size-4 shrink-0 accent-lime"
            />
            <span>Email me about new tools (about once a month)</span>
          </label>
        )}
        <Button type="submit" className="w-full" size="lg" disabled={send.isPending}>
          <SwapLabel labels={[signup ? "Email me a sign-up link" : "Email me a sign-in link", "Sending…"]} active={send.isPending ? 1 : 0} />
        </Button>
      </form>
      {import.meta.env.DEV && (
        <a
          href={`/api/dev-login?next=${encodeURIComponent(next ?? "/")}`}
          className="mt-3 flex min-h-9 items-center justify-center rounded-[6px] border border-dashed border-smoke text-[12.5px] text-fog transition-colors duration-150 ease-[ease] hover:text-paper pointer-coarse:min-h-11"
        >
          Skip sign-in (dev only)
        </a>
      )}
      <p className="mt-4 text-[12.5px] text-fog">
        By continuing you agree to the{" "}
        <a className="underline hover:text-mist" href={siteUrl("/legal/terms")}>
          terms
        </a>{" "}
        and{" "}
        <a className="underline hover:text-mist" href={siteUrl("/legal/privacy")}>
          privacy policy
        </a>
        .
      </p>
    </AuthLayout>
  );
}

/** Placeholder card while the session check runs: same blocks and heights as the sign-in form. */
function LoginPending() {
  return (
    <AuthLayout footer={<Skeleton className="mx-auto h-5 w-52" />}>
      <div aria-busy="true">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-7 w-32" />
        <Skeleton className="mt-1.5 h-5" />
        <Skeleton className="mt-6 h-11" />
        <Skeleton className="mx-auto my-5 h-4 w-28" />
        <Skeleton className="h-5 w-28" />
        <Skeleton className="mt-1.5 h-9 pointer-coarse:h-11" />
        <Skeleton className="mt-4 h-11" />
        <Skeleton className="mt-4 h-4 w-3/4" />
      </div>
    </AuthLayout>
  );
}

/** Development only: no real email is sent, so show the captured link and the dev inbox. */
function DevInboxHelper({ email }: { email: string }) {
  const link = useQuery({
    queryKey: ["dev-link", email],
    queryFn: () => api.auth.devLatestLink(email),
    refetchInterval: (q) => (q.state.data?.link ? false : 1500),
  });
  const inbox = `${window.location.protocol}//${window.location.hostname}:4322/dev/inbox`;
  return (
    <div className="mt-5 w-full rounded-[8px] border border-dashed border-smoke bg-white/[0.02] p-4 text-left text-sm">
      <p className="font-[590] text-soft-amber">Development mode</p>
      <p className="mt-1 text-mist">Emails are captured locally instead of being sent.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {link.data?.link ? (
          <Button asChild size="sm">
            <a href={link.data.link.url}>Open my sign-in link</a>
          </Button>
        ) : (
          <span className="text-[12.5px] text-fog">Waiting for the email…</span>
        )}
        <Button asChild size="sm" variant="secondary">
          <a href={inbox}>Open dev inbox</a>
        </Button>
      </div>
    </div>
  );
}

/** Google "G" mark, drawn inline (no image request). Brand colours are required by Google's guidelines. */
function GoogleIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="size-4">
      <path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5a5.6 5.6 0 0 1-2.4 3.6v3h3.9c2.3-2.1 3.5-5.2 3.5-8.8z" />
      <path fill="#34A853" d="M12 24c3.2 0 6-1.1 8-2.9l-3.9-3c-1.1.7-2.5 1.2-4.1 1.2-3.1 0-5.8-2.1-6.7-5H1.3v3.1A12 12 0 0 0 12 24z" />
      <path fill="#FBBC05" d="M5.3 14.3a7.2 7.2 0 0 1 0-4.6V6.6h-4a12 12 0 0 0 0 10.8l4-3.1z" />
      <path fill="#EA4335" d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4A12 12 0 0 0 1.3 6.6l4 3.1c.9-2.9 3.6-4.9 6.7-4.9z" />
    </svg>
  );
}
