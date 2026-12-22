import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { csrfProblem } from "../auth/csrf";
import { createAuth, googleEnabled, SESSION_COOKIE } from "../auth/auth";
import { peekMagicLink } from "../auth/peek";
import { getSessionState } from "../auth/session";
import { appOrigin } from "../auth/urls";
import { isDev } from "../env";
import {
  addLinkedEmail,
  bulkSetEmailForms,
  confirmRecipient,
  emailFormUsage,
  listLinkedEmails,
  peekRecipientToken,
  removeLinkedEmail,
  resendVerification,
} from "../recipients";
import { deleteAccount, getDashboard, getMe, pendingDeletionMessage, updateProfile } from "./account";
import { availability } from "../integrations/availability";
import { exportCsv } from "./csv";
import { owner, self, v, workspace, type AppEnv } from "./http";
import { requiredRole, resolveWorkspace, roleAllows } from "../team";
import { allowSite, formSites, reviewSite } from "../formSites";
import { accountRoutes } from "./routes/account";
import { adminRoutes } from "./routes/admin";
import { apiKeyRoutes } from "./routes/apiKeys";
import { billingRoutes } from "./routes/billing";
import { formExtraRoutes } from "./routes/forms";
import { inboxRoutes, listFilterQuery, noteViewer } from "./routes/inbox";
import { integrationRoutes } from "./routes/integrations";
import { oauthAppRoutes } from "./routes/oauth";
import { uploadAppRoutes } from "./routes/uploads";
import { formSettingsSchema } from "./validation";
import { AppError } from "./errors";
import { isLocalRequest } from "../devLogin";
import { createForm, deleteForm, duplicateForm, formUsage, getFormDetail, listDeletedForms, listForms, restoreForm, setFormPaused, updateFormSettings } from "./forms";
import { deleteSubmissions, getSubmission, listSubmissions, markSpam } from "./submissions";


const tokenBody = z.object({ token: z.string().min(1).max(100) });
const idsBody = z.object({ ids: z.array(z.string().regex(/^sub_[0-9A-Z]{26}$/)).min(1).max(100) });

/** Same-origin JSON only, never cached. Applied to every /api/app and /api/auth route. */
const guard: MiddlewareHandler<AppEnv> = async (c, next) => {
  const problem = csrfProblem(c.req.raw);
  if (problem) return c.json({ ok: false as const, error: problem }, 403);
  await next();
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
};

const PUBLIC_APP_PATHS = new Set(["/api/app/config"]);

/** Paths an account inside its 30-day deletion grace period may still call (WP6: restore screen). */
const PENDING_DELETION_PATHS = new Set(["/api/app/account/restore"]);

const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (PUBLIC_APP_PATHS.has(c.req.path)) return next();
  const state = await getSessionState(c.req.raw, c.env);
  if (!state) return c.json({ ok: false as const, error: "Please sign in." }, 401);
  // 410: the SPA shows the restore screen. Nothing else is reachable until the account is restored.
  if (state.deletedAt && !PENDING_DELETION_PATHS.has(c.req.path)) {
    return c.json({ ok: false as const, error: pendingDeletionMessage(state.deletedAt) }, 410);
  }
  c.set("session", state.session);
  await next();
};

/**
 * Team support (WP6): resolve the selected workspace (X-Workspace-Id, membership checked in team.ts) and refuse
 * routes the user's role there may not call. Owner = everything; admin = forms, settings, integrations, linked
 * emails; member = read forms and submissions. Personal routes (profile, preferences) always act on the user.
 */
const workspaceGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (PUBLIC_APP_PATHS.has(c.req.path)) return next();
  const ws = await resolveWorkspace(c.env, c.get("session").user, c.req.header("x-workspace-id"));
  c.set("workspace", ws);
  const need = requiredRole(c.req.method, c.req.path);
  if (!roleAllows(ws.role, need)) {
    const error = need === "owner" ? "Only the workspace owner can do this." : "Your role in this team can't make changes here.";
    return c.json({ ok: false as const, error }, 403);
  }
  await next();
};


export const appApi = new Hono<AppEnv>()
  .use("/api/auth/*", guard)
  .use("/api/app/*", guard)
  .use("/api/app/*", requireSession)
  .use("/api/app/*", workspaceGuard)

  // ---------------------------------------------------------------- auth (ours, before the Better Auth catch-all)
  .post("/api/auth/peek", v("json", tokenBody), async (c) => {
    return c.json({ ok: true as const, token: await peekMagicLink(c.env, c.req.valid("json").token) });
  })
  .get("/api/auth/dev/latest-link", v("query", z.object({ email: z.string().max(254) })), async (c) => {
    if (!isDev(c.env) || !isLocalRequest(c.req.raw)) return c.json({ ok: false as const, error: "Not found." }, 404);
    const row = await c.env.DB.prepare(`SELECT text_body, created_at FROM dev_outbox WHERE to_email = ?1 ORDER BY id DESC LIMIT 1`)
      .bind(c.req.valid("query").email.trim().toLowerCase())
      .first<{ text_body: string; created_at: number }>();
    const url = row?.text_body.match(/https?:\/\/\S+\/auth\/callback\?token=[A-Za-z0-9_-]+(&next=\S+)?/)?.[0] ?? null;
    return c.json({ ok: true as const, link: url && row ? { url, sentAt: row.created_at } : null });
  })
  .post("/api/auth/recipient/peek", v("json", tokenBody), async (c) => {
    const info = await peekRecipientToken(c.env, c.req.valid("json").token);
    return c.json({ ok: true as const, token: info });
  })
  .post("/api/auth/recipient/confirm", v("json", tokenBody), async (c) => {
    const res = await confirmRecipient(c.env, c.req.valid("json").token);
    return c.json({ ok: true as const, email: res.email });
  })
  // Better Auth: magic link, Google, session, sign-out. The verify endpoint uses the token on GET, so it only
  // answers fetches from our SPA (custom header): a link or a mail scanner opening it directly gets 403.
  .on(["GET", "POST"], "/api/auth/*", async (c) => {
    if (c.req.path === "/api/auth/magic-link/verify" && !c.req.header("x-requested-with")) {
      return c.json({ ok: false as const, error: "Open the link from your email to sign in." }, 403);
    }
    const res = await createAuth(c.env, c.req.raw).handler(c.req.raw);
    // Better Auth echoes the session token in JSON on verify/get-session; the SPA never needs it, and leaving it
    // out keeps the session reachable only through the HttpOnly cookie.
    if (res.headers.get("content-type")?.includes("application/json") && res.status === 200) {
      const body = (await res.clone().json().catch(() => null)) as Record<string, any> | null;
      if (body && typeof body === "object" && ("token" in body || body.session?.token)) {
        delete body.token;
        if (body.session) delete body.session.token;
        const headers = new Headers(res.headers);
        headers.delete("content-length");
        return new Response(JSON.stringify(body), { status: res.status, headers });
      }
    }
    return res;
  })

  // ---------------------------------------------------------------- public config
  .get("/api/app/config", (c) => c.json({ ok: true as const, googleEnabled: googleEnabled(c.env), dev: isDev(c.env), availability: availability(c.env) }))

  // ---------------------------------------------------------------- account
  .get("/api/app/me", async (c) => c.json({ ok: true as const, ...(await getMe(c.env, self(c), workspace(c))) }))
  .get("/api/app/dashboard", async (c) => c.json({ ok: true as const, ...(await getDashboard(c.env, owner(c).id)) }))
  .patch("/api/app/account", v("json", z.object({ name: z.string().max(80).nullable() })), async (c) => {
    await updateProfile(c.env, self(c).id, c.req.valid("json"));
    return c.json({ ok: true as const });
  })
  .post("/api/app/account/delete", v("json", z.object({ confirmEmail: z.string().max(254) })), async (c) => {
    await deleteAccount(c.env, self(c), c.req.valid("json").confirmEmail);
    // Sessions are already deleted in D1; also drop the cookie (plain and __Secure- variants).
    for (const name of [SESSION_COOKIE, `__Secure-${SESSION_COOKIE}`]) {
      c.header("Set-Cookie", `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${name.startsWith("__Secure-") ? "; Secure" : ""}`, { append: true });
    }
    return c.json({ ok: true as const });
  })

  // ---------------------------------------------------------------- forms
  .get("/api/app/forms", async (c) => c.json({ ok: true as const, forms: await listForms(c.env, owner(c).id) }))
  .post(
    "/api/app/forms",
    v("json", z.object({ name: z.string().max(120), website: z.string().max(2048).optional(), recipientIds: z.array(z.string().max(40)).max(50) })),
    async (c) => {
      const form = await createForm(c.env, owner(c), c.req.valid("json"));
      return c.json({ ok: true as const, form }, 201);
    },
  )
  // Registered before /api/app/forms/:id: Hono runs the first matching route, so "deleted" is never read as an id.
  .get("/api/app/forms/deleted", async (c) => c.json({ ok: true as const, forms: await listDeletedForms(c.env, owner(c).id) }))
  .get("/api/app/forms/:id", async (c) => c.json({ ok: true as const, form: await getFormDetail(c.env, owner(c).id, c.req.param("id")) }))
  .get("/api/app/forms/:id/usage", async (c) => c.json({ ok: true as const, usage: await formUsage(c.env, owner(c).id, c.req.param("id")) }))
  // Which websites the form is used on, and what to do about one of them.
  .get("/api/app/forms/:id/sites", async (c) => c.json({ ok: true as const, ...(await formSites(c.env, owner(c).id, c.req.param("id"))) }))
  .post("/api/app/forms/:id/sites", v("json", z.object({ host: z.string().min(1).max(253), action: z.enum(["allow", "review"]) })), async (c) => {
    const { host, action } = c.req.valid("json");
    const run = action === "allow" ? allowSite : reviewSite;
    return c.json({ ok: true as const, ...(await run(c.env, owner(c).id, c.req.param("id"), host)) });
  })
  .patch("/api/app/forms/:id/settings", v("json", formSettingsSchema), async (c) => {
    const form = await updateFormSettings(c.env, owner(c), c.req.param("id"), c.req.valid("json"));
    return c.json({ ok: true as const, form });
  })
  .post("/api/app/forms/:id/duplicate", async (c) => {
    const form = await duplicateForm(c.env, owner(c), c.req.param("id"));
    return c.json({ ok: true as const, form }, 201);
  })
  .put("/api/app/forms/:id/status", v("json", z.object({ paused: z.boolean() })), async (c) => {
    await setFormPaused(c.env, owner(c).id, c.req.param("id"), c.req.valid("json").paused);
    return c.json({ ok: true as const });
  })
  .delete("/api/app/forms/:id", async (c) => {
    await deleteForm(c.env, owner(c).id, c.req.param("id"));
    return c.json({ ok: true as const });
  })
  .post("/api/app/forms/:id/restore", async (c) => {
    const form = await restoreForm(c.env, owner(c), c.req.param("id"));
    return c.json({ ok: true as const, form });
  })

  // ---------------------------------------------------------------- submissions
  .get(
    "/api/app/forms/:id/submissions",
    v("query", z.object({ view: z.enum(["inbox", "spam"]).optional(), cursor: z.string().max(40).optional(), q: z.string().max(100).optional() }).extend(listFilterQuery.shape)),
    async (c) => {
      const q = c.req.valid("query");
      const page = await listSubmissions(c.env, owner(c).id, c.req.param("id"), { ...q, spam: q.view === "spam" });
      return c.json({ ok: true as const, ...page });
    },
  )
  .get("/api/app/forms/:id/submissions/:sid", async (c) =>
    c.json({ ok: true as const, submission: await getSubmission(c.env, owner(c).id, c.req.param("id"), c.req.param("sid"), noteViewer(c)) }),
  )
  .post("/api/app/forms/:id/submissions/mark-spam", v("json", idsBody.extend({ spam: z.boolean() })), async (c) => {
    const { ids, spam } = c.req.valid("json");
    return c.json({ ok: true as const, ...(await markSpam(c.env, owner(c).id, c.req.param("id"), ids, spam)) });
  })
  .post("/api/app/forms/:id/submissions/delete", v("json", idsBody), async (c) => {
    return c.json({ ok: true as const, ...(await deleteSubmissions(c.env, owner(c).id, c.req.param("id"), c.req.valid("json").ids)) });
  })
  .get(
    "/api/app/forms/:id/export.csv",
    // fields: comma-separated field names to include (default all); ids: comma-separated submission ids (default all).
    v("query", z.object({ view: z.enum(["inbox", "spam"]).optional(), fields: z.string().max(4000).optional(), ids: z.string().max(3100).optional() })),
    async (c) => {
    const q = c.req.valid("query");
    const list = (s?: string) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined);
    const { body, filename } = await exportCsv(c.env, owner(c).id, c.req.param("id"), q.view === "spam", { fields: list(q.fields), ids: list(q.ids) });
    return c.body(body, 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "X-Content-Type-Options": "nosniff",
    });
  },
  )

  // ---------------------------------------------------------------- linked emails
  .get("/api/app/emails", async (c) => c.json({ ok: true as const, emails: await listLinkedEmails(c.env, owner(c)) }))
  .post("/api/app/emails", v("json", z.object({ email: z.string().max(254) })), async (c) => {
    const res = await addLinkedEmail(c.env, appOrigin(c.env, c.req.raw), owner(c), c.req.valid("json").email);
    return c.json({ ok: true as const, id: res.id }, 201);
  })
  .post("/api/app/emails/:id/resend", async (c) => {
    await resendVerification(c.env, appOrigin(c.env, c.req.raw), owner(c), c.req.param("id"));
    return c.json({ ok: true as const });
  })
  .delete("/api/app/emails/:id", async (c) => {
    await removeLinkedEmail(c.env, owner(c).id, c.req.param("id"));
    return c.json({ ok: true as const });
  })
  // Bulk: which forms send to this email, and add it to / take it off many forms in one save.
  .get("/api/app/emails/:id/forms", async (c) => {
    const res = await emailFormUsage(c.env, owner(c), c.req.param("id"));
    return c.json({ ok: true as const, ...res });
  })
  .post(
    "/api/app/emails/:id/forms",
    v("json", z.object({ add: z.array(z.string().max(40)).max(500).optional(), remove: z.array(z.string().max(40)).max(500).optional() })),
    async (c) => {
      const res = await bulkSetEmailForms(c.env, owner(c), c.req.param("id"), c.req.valid("json"));
      return c.json({ ok: true as const, ...res });
    },
  )

  // ---------------------------------------------------------------- feature-parity sub-routers (one per work package)
  .route("/", formExtraRoutes) // WP5
  .route("/", uploadAppRoutes) // WP2
  .route("/", integrationRoutes) // WP3
  .route("/", apiKeyRoutes) // WP4
  .route("/", billingRoutes) // Dodo Payments
  .route("/", inboxRoutes) // W1-C
  .route("/", oauthAppRoutes) // MCP OAuth consent and connected apps
  .route("/", adminRoutes) // site admin: Users page
  .route("/", accountRoutes); // WP6

appApi.onError((err, c) => {
  if (err instanceof AppError) return c.json({ ok: false as const, error: err.message, field: err.field }, err.status);
  console.error("app api error", err instanceof Error ? err.message : String(err));
  return c.json({ ok: false as const, error: "Something went wrong on our side. Please try again." }, 500);
});
appApi.notFound((c) => c.json({ ok: false as const, error: "Not found." }, 404));

export type AppApi = typeof appApi;
