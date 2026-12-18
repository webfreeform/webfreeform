/** Restore routes through the real dashboard router: route order, team roles, and other accounts. */
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/server/env";
import { createD1, createKv, seedOwner } from "./helpers/d1";

// Same stand-in session as team-router.test.ts: X-Test-User names the signed-in user.
vi.mock("../../src/server/auth/session", async (orig) => {
  const mod = await orig<typeof import("../../src/server/auth/session")>();
  return {
    ...mod,
    getSessionState: async (req: Request, env: Env) => {
      const id = req.headers.get("x-test-user");
      if (!id) return null;
      const u = await env.DB.prepare(`SELECT id, email, name, plan, deleted_at FROM users WHERE id = ?1`)
        .bind(id)
        .first<{ id: string; email: string; name: string; plan: string; deleted_at: number | null }>();
      if (!u) return null;
      return {
        session: { id: `ses_${id}`, expiresAt: Date.now() + 1e6, user: { id: u.id, email: u.email, name: u.name || null, plan: u.plan, role: "user" } },
        deletedAt: u.deleted_at,
      };
    },
  };
});

const { appApi } = await import("../../src/server/app/router");

function setup() {
  const { db, d1 } = createD1();
  const { kv } = createKv();
  const env = {
    DB: d1,
    CACHE: kv,
    ENVIRONMENT: "development",
    SECRET_KEY: "test-secret-key",
    APP_NAME: "WebfreeForm",
    MAIL_FROM: "notifications@notify.example.test",
  } as unknown as Env;
  seedOwner(db, { user: "usr_owner", form: "frm_owner", email: "owner@example.test" });
  seedOwner(db, { user: "usr_bob", form: "frm_bob", email: "bob@example.test" });
  seedOwner(db, { user: "usr_eve", form: "frm_eve", email: "eve@example.test" });
  db.prepare(`INSERT INTO workspace_members (owner_id, user_id, role, created_at) VALUES ('usr_owner', 'usr_bob', 'member', 1)`).run();
  const call = (user: string, method: string, path: string, ws?: string) => {
    const headers: Record<string, string> = { "x-test-user": user, "x-requested-with": "fetch", accept: "application/json" };
    if (ws) headers["x-workspace-id"] = ws;
    return appApi.request(`http://app.test${path}`, { method, headers }, env);
  };
  return { db, call };
}

describe("dashboard routes for deleted forms", () => {
  it("GET /api/app/forms/deleted is its own route, not a form called 'deleted'", async () => {
    const { call } = setup();
    expect((await call("usr_owner", "DELETE", "/api/app/forms/frm_owner")).status).toBe(200);
    const res = await call("usr_owner", "GET", "/api/app/forms/deleted");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { forms: { id: string }[] };
    expect(body.forms.map((f) => f.id)).toEqual(["frm_owner"]);
  });

  it("delete then restore keeps the key; the live list shows it again", async () => {
    const { call, db } = setup();
    const key = (db.prepare(`SELECT access_key FROM forms WHERE id = 'frm_owner'`).get() as { access_key: string }).access_key;
    await call("usr_owner", "DELETE", "/api/app/forms/frm_owner");
    const restored = await call("usr_owner", "POST", "/api/app/forms/frm_owner/restore");
    expect(restored.status).toBe(200);
    expect(((await restored.json()) as { form: { accessKey: string } }).form.accessKey).toBe(key);
    const list = (await (await call("usr_owner", "GET", "/api/app/forms")).json()) as { forms: { id: string }[] };
    expect(list.forms.map((f) => f.id)).toEqual(["frm_owner"]);
  });

  it("a member sees the deleted list but can't restore; another account can't touch it", async () => {
    const { call } = setup();
    await call("usr_owner", "DELETE", "/api/app/forms/frm_owner");
    expect((await call("usr_bob", "GET", "/api/app/forms/deleted", "usr_owner")).status).toBe(200);
    expect((await call("usr_bob", "POST", "/api/app/forms/frm_owner/restore", "usr_owner")).status).toBe(403);
    expect((await call("usr_eve", "POST", "/api/app/forms/frm_owner/restore")).status).toBe(404);
    const eve = (await (await call("usr_eve", "GET", "/api/app/forms/deleted")).json()) as { forms: unknown[] };
    expect(eve.forms).toEqual([]);
  });

  it("usage is readable by the team and refuses other accounts' forms", async () => {
    const { call } = setup();
    expect((await call("usr_bob", "GET", "/api/app/forms/frm_owner/usage", "usr_owner")).status).toBe(200);
    expect((await call("usr_eve", "GET", "/api/app/forms/frm_owner/usage")).status).toBe(404);
  });
});
