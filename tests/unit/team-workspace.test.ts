import { describe, expect, it } from "vitest";
import type { SessionUser } from "../../src/server/auth/session";
import type { Env } from "../../src/server/env";
import { sha256Hex } from "../../src/server/ids";
import {
  acceptInvite,
  createInvite,
  getTeam,
  MAX_INVITES_PER_DAY,
  removeMember,
  renameWorkspace,
  requiredRole,
  resolveWorkspace,
  revokeInvite,
  roleAllows,
  setMemberRole,
  workspaceContext,
} from "../../src/server/team";
import { createD1, createKv, seedOwner } from "./helpers/d1";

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
  const user = (id: string, email: string): SessionUser => ({ id, email, name: null, plan: "free", role: "user" });
  return {
    db,
    env,
    owner: user("usr_owner", "owner@example.test"),
    bob: user("usr_bob", "bob@example.test"),
    eve: user("usr_eve", "eve@example.test"),
  };
}

const own = (u: SessionUser) => ({ owner: u, role: "owner" as const, isOwn: true });
const lastInviteToken = (db: ReturnType<typeof setup>["db"]) => {
  const row = db.prepare(`SELECT text_body FROM dev_outbox ORDER BY id DESC LIMIT 1`).get() as { text_body: string };
  return row.text_body.match(/\/invite\/([A-Za-z0-9_-]+)/)![1]!;
};

describe("role guard policy", () => {
  it("lets members read forms and submissions but not change them", () => {
    expect(requiredRole("GET", "/api/app/forms")).toBe("member");
    expect(requiredRole("GET", "/api/app/forms/frm_1/submissions")).toBe("member");
    expect(requiredRole("GET", "/api/app/forms/frm_1/export.csv")).toBe("member");
    expect(requiredRole("GET", "/api/app/forms/frm_1/submissions/sub_1/files/upl_1")).toBe("member");
    expect(requiredRole("POST", "/api/app/forms")).toBe("admin");
    expect(requiredRole("PATCH", "/api/app/forms/frm_1/settings")).toBe("admin");
    expect(requiredRole("POST", "/api/app/forms/frm_1/submissions/delete")).toBe("admin");
    expect(requiredRole("PUT", "/api/app/forms/order")).toBe("admin");
  });
  it("keeps integrations, linked emails and suppressions for admins, and team and API keys for the owner", () => {
    expect(requiredRole("GET", "/api/app/forms/frm_1/integrations")).toBe("admin");
    expect(requiredRole("GET", "/api/app/forms/frm_1/integrations/int_1/google/picker")).toBe("admin");
    expect(requiredRole("GET", "/api/app/forms/frm_1/deliveries")).toBe("admin");
    expect(requiredRole("GET", "/api/app/emails")).toBe("admin");
    expect(requiredRole("GET", "/api/app/suppressions")).toBe("admin");
    expect(requiredRole("GET", "/api/app/api-keys")).toBe("owner");
    expect(requiredRole("POST", "/api/app/api-keys")).toBe("owner");
    expect(requiredRole("PATCH", "/api/app/team")).toBe("owner");
    expect(requiredRole("POST", "/api/app/team/invites")).toBe("owner");
    expect(requiredRole("PATCH", "/api/app/team/members/usr_1")).toBe("owner");
    expect(requiredRole("GET", "/api/app/team")).toBe("member");
    expect(requiredRole("DELETE", "/api/app/team/members/usr_1")).toBe("member"); // leave; checked in removeMember
  });
  it("treats profile, preferences, invite acceptance and own-account routes as personal", () => {
    for (const [m, p] of [
      ["GET", "/api/app/me"],
      ["GET", "/api/app/preferences"],
      ["PATCH", "/api/app/preferences"],
      ["PATCH", "/api/app/account"],
      ["POST", "/api/app/account/delete"],
      ["POST", "/api/app/account/restore"],
      ["POST", "/api/app/team/invites/accept"],
    ] as const)
      expect(requiredRole(m, p)).toBe("self");
  });
  it("closes unknown routes to everyone but the owner", () => {
    expect(requiredRole("GET", "/api/app/something-new")).toBe("owner");
    expect(roleAllows("admin", "owner")).toBe(false);
    expect(roleAllows("member", "admin")).toBe(false);
    expect(roleAllows("member", "member")).toBe(true);
    expect(roleAllows("member", "self")).toBe(true);
    expect(roleAllows("owner", "owner")).toBe(true);
  });
});

describe("workspace resolution", () => {
  it("falls back to the user's own workspace for missing, malformed or unknown ids", async () => {
    const { env, bob } = setup();
    for (const id of [null, "", "usr_bob", "usr_owner", "x'; DROP TABLE users;--"]) {
      const ws = await resolveWorkspace(env, bob, id);
      expect(ws).toMatchObject({ role: "owner", isOwn: true });
      expect(ws.owner.id).toBe("usr_bob");
    }
  });

  it("acts as the workspace owner with the member's role, and stops at once when removed or the owner is deleted", async () => {
    const { db, env, owner, bob } = setup();
    db.prepare(`INSERT INTO workspace_members (owner_id, user_id, role, created_at) VALUES ('usr_owner', 'usr_bob', 'admin', 1)`).run();
    const ws = await resolveWorkspace(env, bob, "usr_owner");
    expect(ws).toMatchObject({ role: "admin", isOwn: false });
    expect(ws.owner).toMatchObject({ id: owner.id, email: owner.email, plan: "free" });

    db.prepare(`UPDATE users SET deleted_at = 1 WHERE id = 'usr_owner'`).run();
    expect((await resolveWorkspace(env, bob, "usr_owner")).owner.id).toBe("usr_bob");
    db.prepare(`UPDATE users SET deleted_at = NULL WHERE id = 'usr_owner'`).run();
    db.prepare(`DELETE FROM workspace_members`).run();
    expect((await resolveWorkspace(env, bob, "usr_owner")).owner.id).toBe("usr_bob");
  });

  it("lists the other workspaces the user can switch to, including their own when acting elsewhere", async () => {
    const { db, env, owner, bob } = setup();
    db.prepare(`INSERT INTO workspace_members (owner_id, user_id, role, created_at) VALUES ('usr_owner', 'usr_bob', 'member', 1)`).run();
    await renameWorkspace(env, owner.id, "  Acme\u202e studio  ");
    const home = await workspaceContext(env, bob, own(bob));
    expect(home).toMatchObject({ ownerId: "usr_bob", role: "owner", others: [{ ownerId: "usr_owner", name: "Acme studio", role: "member" }] });
    const away = await workspaceContext(env, bob, await resolveWorkspace(env, bob, "usr_owner"));
    expect(away).toMatchObject({ ownerId: "usr_owner", name: "Acme studio", role: "member" });
    expect(away.others).toEqual([{ ownerId: "usr_bob", name: "bob@example.test", role: "owner" }]);
  });
});

describe("invites", () => {
  it("emails a single-use 7-day link, stores only its hash, and adds the member on accept", async () => {
    const { db, env, owner, bob } = setup();
    const invite = await createInvite(env, "https://app.example.test", own(owner), owner, { email: " Bob@Example.test ", role: "admin" });
    expect(invite).toMatchObject({ email: "bob@example.test", role: "admin" });
    expect(invite.expiresAt - invite.createdAt).toBe(7 * 86_400_000);
    const mail = db.prepare(`SELECT to_email, subject, text_body, html_body FROM dev_outbox`).get() as Record<string, string>;
    expect(mail.to_email).toBe("bob@example.test");
    expect(mail.subject).toBe("owner@example.test invited you to a team on WebfreeForm");
    const token = lastInviteToken(db);
    const stored = db.prepare(`SELECT token_hash FROM workspace_invites`).get() as { token_hash: string };
    expect(stored.token_hash).toBe(await sha256Hex(token));
    expect(JSON.stringify(db.prepare(`SELECT * FROM workspace_invites`).all())).not.toContain(token);

    expect(await acceptInvite(env, bob, token)).toEqual({ ownerId: "usr_owner" });
    expect(db.prepare(`SELECT role FROM workspace_members WHERE owner_id = 'usr_owner' AND user_id = 'usr_bob'`).get()).toEqual({ role: "admin" });
    // Accepting again is harmless for the same person.
    expect(await acceptInvite(env, bob, token)).toEqual({ ownerId: "usr_owner" });
  });

  it("an invite whose member could not be added stays open, so the link works on the next click", async () => {
    const { db, env, owner, bob } = setup();
    await createInvite(env, "https://app.example.test", own(owner), owner, { email: bob.email, role: "member" });
    const token = lastInviteToken(db);
    db.exec(`CREATE TRIGGER no_members BEFORE INSERT ON workspace_members BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await expect(acceptInvite(env, bob, token)).rejects.toThrow("disk full");
    db.exec(`DROP TRIGGER no_members`);
    expect(await acceptInvite(env, bob, token)).toEqual({ ownerId: owner.id });
  });

  it("refuses a different signed-in email, an expired link and a revoked one", async () => {
    const { env, owner, bob, eve, db } = setup();
    await createInvite(env, "https://app.example.test", own(owner), owner, { email: "bob@example.test", role: "member" });
    const token = lastInviteToken(db);
    await expect(acceptInvite(env, eve, token)).rejects.toMatchObject({ status: 403 });
    await expect(acceptInvite(env, bob, token, Date.now() + 8 * 86_400_000)).rejects.toMatchObject({ status: 410 });
    const { id } = db.prepare(`SELECT id FROM workspace_invites`).get() as { id: string };
    await revokeInvite(env, owner.id, id);
    await expect(acceptInvite(env, bob, token)).rejects.toMatchObject({ status: 404 });
    await expect(acceptInvite(env, bob, "not-a-token")).rejects.toMatchObject({ status: 404 });
    // Another owner can't revoke it.
    await expect(revokeInvite(env, "usr_eve", id)).rejects.toMatchObject({ status: 404 });
  });

  it("refuses inviting yourself or an existing member, and keeps to the seat limit (3 during early access)", async () => {
    const { db, env, owner } = setup();
    await expect(createInvite(env, "https://a.test", own(owner), owner, { email: "owner@example.test", role: "member" })).rejects.toMatchObject({ status: 400 });
    db.prepare(`INSERT INTO workspace_members (owner_id, user_id, role, created_at) VALUES ('usr_owner', 'usr_bob', 'member', 1)`).run();
    await expect(createInvite(env, "https://a.test", own(owner), owner, { email: "bob@example.test", role: "member" })).rejects.toMatchObject({ status: 409 });
    await createInvite(env, "https://a.test", own(owner), owner, { email: "a@example.test", role: "member" });
    await createInvite(env, "https://a.test", own(owner), owner, { email: "b@example.test", role: "member" });
    // Re-sending to a pending address replaces the old invite instead of taking a new seat.
    await createInvite(env, "https://a.test", own(owner), owner, { email: "b@example.test", role: "admin" });
    await expect(createInvite(env, "https://a.test", own(owner), owner, { email: "c@example.test", role: "member" })).rejects.toMatchObject({ status: 409 });
    const team = await getTeam(env, own(owner));
    expect(team.maxMembers).toBe(3);
    expect(team.members.map((m) => [m.email, m.role])).toEqual([
      ["owner@example.test", "owner"],
      ["bob@example.test", "member"],
    ]);
    expect(team.invites.map((i) => [i.email, i.role])).toEqual([
      ["a@example.test", "member"],
      ["b@example.test", "admin"],
    ]);
  });

  it("limits invite emails per day", async () => {
    const { db, env, owner } = setup();
    for (let i = 0; i < MAX_INVITES_PER_DAY; i++) {
      db.prepare(
        `INSERT INTO workspace_invites (id, owner_id, email, role, token_hash, invited_by, expires_at, created_at, revoked_at)
         VALUES (?, 'usr_owner', ?, 'member', ?, 'usr_owner', ?, ?, 1)`,
      ).run(`inv_${i}`, `x${i}@example.test`, `h${i}`, Date.now() + 1e6, Date.now());
    }
    await expect(createInvite(env, "https://a.test", own(owner), owner, { email: "new@example.test", role: "member" })).rejects.toMatchObject({ status: 429 });
  });

  it("hides pending invites from admins and members", async () => {
    const { db, env, owner, bob } = setup();
    db.prepare(`INSERT INTO workspace_members (owner_id, user_id, role, created_at) VALUES ('usr_owner', 'usr_bob', 'admin', 1)`).run();
    await createInvite(env, "https://a.test", own(owner), owner, { email: "a@example.test", role: "member" });
    const asAdmin = await getTeam(env, await resolveWorkspace(env, bob, "usr_owner"));
    expect(asAdmin.invites).toEqual([]);
    expect(asAdmin.members).toHaveLength(2);
  });
});

describe("members", () => {
  it("only the owner changes roles or removes others; anyone can leave; the owner stays", async () => {
    const { db, env, owner, bob, eve } = setup();
    db.prepare(`INSERT INTO workspace_members (owner_id, user_id, role, created_at) VALUES ('usr_owner', 'usr_bob', 'member', 1), ('usr_owner', 'usr_eve', 'admin', 2)`).run();
    await setMemberRole(env, owner.id, bob.id, "admin");
    expect(db.prepare(`SELECT role FROM workspace_members WHERE user_id = 'usr_bob'`).get()).toEqual({ role: "admin" });
    await expect(setMemberRole(env, owner.id, owner.id, "member")).rejects.toMatchObject({ status: 400 });
    await expect(setMemberRole(env, "usr_eve", bob.id, "member")).rejects.toMatchObject({ status: 404 }); // not eve's workspace

    const eveWs = await resolveWorkspace(env, eve, "usr_owner");
    await expect(removeMember(env, eveWs, eve.id, bob.id)).rejects.toMatchObject({ status: 403 });
    await expect(removeMember(env, eveWs, eve.id, owner.id)).rejects.toMatchObject({ status: 400 });
    await removeMember(env, eveWs, eve.id, eve.id); // leave
    await removeMember(env, own(owner), owner.id, bob.id);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM workspace_members`).get()).toEqual({ n: 0 });
  });
});
