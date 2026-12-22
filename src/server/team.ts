import { AppError, bad, normEmail, notFound } from "./app/errors";
import { featureLimits, type TeamRole } from "./app/features";
import type { TeamData, TeamInvite, TeamMember, WorkspaceContext } from "./app/types";
import type { SessionUser } from "./auth/session";
import { DAY, looksLikeToken, randomToken } from "./auth/tokens";
import { inviteEmail } from "./email/templates/invite";
import type { Env } from "./env";
import { newId, sha256Hex } from "./ids";
import { sendEmail } from "./mailer";

/**
 * Teams (docs/plan/11-feature-parity.md, WP6). A workspace is an owner account; members act on the owner's
 * forms with a role. The owner is implicit (never a row in workspace_members) and cannot be removed or
 * transferred in this phase.
 *
 *   owner  : everything, including the team, API keys and account deletion
 *   admin  : forms, settings, integrations, linked emails
 *   member : reads forms and submissions
 *
 * Every dashboard route gets the acting owner from ONE resolver (resolveWorkspace, through owner(c) in
 * app/http.ts), so data access keeps using the owner id exactly as before (R-ISO-1).
 */

export interface ActingWorkspace {
  /** The workspace owner. Every data query is scoped to owner.id. */
  owner: SessionUser;
  /** The signed-in user's role in this workspace. "owner" only in their own workspace. */
  role: TeamRole;
  isOwn: boolean;
}

export const INVITE_TTL_MS = 7 * DAY;
/** Invite emails per workspace per 24 h (each one goes to an address nobody has verified yet). */
export const MAX_INVITES_PER_DAY = 20;

const ownWorkspace = (user: SessionUser): ActingWorkspace => ({ owner: user, role: "owner", isOwn: true });
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The workspace a dashboard request acts in. `requested` is the X-Workspace-Id header. Anything that is not a
 * live membership of this user (unknown id, removed member, deleted or blocked owner, plan without teams)
 * falls back to the user's own workspace: the SPA notices from /me and forgets the stale choice.
 */
export async function resolveWorkspace(env: Env, user: SessionUser, requested: string | null | undefined): Promise<ActingWorkspace> {
  if (!requested || requested === user.id || !ID_RE.test(requested)) return ownWorkspace(user);
  const row = await env.DB.prepare(
    `SELECT m.role AS member_role, u.id, u.email, u.name, u.plan, u.role AS sys_role
       FROM workspace_members m JOIN users u ON u.id = m.owner_id
      WHERE m.owner_id = ?1 AND m.user_id = ?2 AND u.deleted_at IS NULL AND COALESCE(u.status, 'active') = 'active'`,
  )
    .bind(requested, user.id)
    .first<{ member_role: string; id: string; email: string; name: string | null; plan: string | null; sys_role: string | null }>();
  if (!row || !featureLimits(row.plan).team.enabled) return ownWorkspace(user);
  return {
    owner: { id: row.id, email: row.email, name: row.name || null, plan: row.plan ?? "free", role: row.sys_role ?? "user" },
    role: row.member_role === "admin" ? "admin" : "member",
    isOwn: false,
  };
}

// ------------------------------------------------------------------------------------------------ role guard

/** "self" = acts on the signed-in user's own account whatever workspace is selected. */
export type Need = "self" | "member" | "admin" | "owner";

const RANK: Record<TeamRole, number> = { member: 1, admin: 2, owner: 3 };

export function roleAllows(role: TeamRole, need: Need): boolean {
  if (need === "self") return true;
  return RANK[role] >= RANK[need];
}

/**
 * The lowest role that may call a dashboard route. Unknown routes need the owner, so a new route is closed to
 * team members until someone adds it here on purpose.
 */
export function requiredRole(method: string, path: string): Need {
  const m = method.toUpperCase();
  const read = m === "GET" || m === "HEAD";
  const p = path.replace(/\/+$/, "");

  // Personal: always the signed-in user's own account.
  if (p === "/api/app/me" && read) return "self";
  if (p === "/api/app/config") return "self";
  // Site admin pages: routes/admin.ts checks users.role of the signed-in user, whatever workspace is selected.
  if (p.startsWith("/api/app/admin/")) return "self";
  if (p === "/api/app/preferences") return "self";
  if (p === "/api/app/account" && m === "PATCH") return "self";
  if ((p === "/api/app/account/delete" || p === "/api/app/account/restore") && m === "POST") return "self";
  if (p === "/api/app/team/invites/accept" && m === "POST") return "self";

  // Team: everyone sees who is in it; leaving is checked in removeMember; everything else is the owner's.
  if (p === "/api/app/team" && read) return "member";
  if (/^\/api\/app\/team\/members\/[^/]+$/.test(p) && m === "DELETE") return "member";
  if (p === "/api/app/team" || p.startsWith("/api/app/team/")) return "owner";

  // API keys: owner only (members never see keys).
  if (p === "/api/app/api-keys" || p.startsWith("/api/app/api-keys/")) return "owner";
  // Billing: the account owner only (routes/billing.ts also refuses anyone acting in another workspace).
  if (p === "/api/app/billing" || p.startsWith("/api/app/billing/")) return "owner";
  // MCP OAuth consent: always connects the user's OWN workspace (routes/oauth.ts uses self(c)), so any selected
  // workspace is fine here. Connected apps are listed and removed like API keys: owner only.
  if (/^\/api\/app\/oauth\/requests\/[^/]+(\/(approve|deny))?$/.test(p)) return "self";
  if (p === "/api/app/connected-apps" || p.startsWith("/api/app/connected-apps/")) return "owner";

  // Linked emails and the suppression list: admins manage recipients.
  if (p === "/api/app/emails" || p.startsWith("/api/app/emails/")) return "admin";
  if (p === "/api/app/suppressions") return "admin";

  if (p === "/api/app/dashboard" && read) return "member";
  if (p === "/api/app/forms") return read ? "member" : "admin";
  if (p.startsWith("/api/app/forms/")) {
    // Integrations and the delivery log (display data, picker tokens): admins only, reads included.
    if (/^\/api\/app\/forms\/[^/]+\/(integrations|deliveries)(\/|$)/.test(p)) return "admin";
    // W1-C notes: members add notes and delete their own (the author check is in app/inbox.ts deleteNote).
    if (/^\/api\/app\/forms\/[^/]+\/submissions\/[^/]+\/notes(\/[^/]+)?$/.test(p) && (m === "POST" || m === "DELETE")) return "member";
    return read ? "member" : "admin";
  }
  return "owner";
}

// ------------------------------------------------------------------------------------------------ names and switcher

const cleanName = (s: string) =>
  s
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);

/** Display name of a workspace: the owner's chosen name, else their name, else their email. */
export async function workspaceName(env: Env, owner: { id: string; email: string; name: string | null }): Promise<string> {
  const row = await env.DB.prepare(`SELECT workspace_name FROM user_preferences WHERE user_id = ?1`)
    .bind(owner.id)
    .first<{ workspace_name: string | null }>();
  return row?.workspace_name || owner.name || owner.email;
}

/** The /me workspace block: where the user is acting, and the other workspaces they can switch to. */
export async function workspaceContext(env: Env, user: SessionUser, ws: ActingWorkspace): Promise<WorkspaceContext> {
  const { results } = await env.DB.prepare(
    `SELECT m.owner_id, m.role, COALESCE(p.workspace_name, NULLIF(u.name, ''), u.email) AS name
       FROM workspace_members m JOIN users u ON u.id = m.owner_id
       LEFT JOIN user_preferences p ON p.user_id = m.owner_id
      WHERE m.user_id = ?1 AND u.deleted_at IS NULL AND COALESCE(u.status, 'active') = 'active'
      ORDER BY m.created_at`,
  )
    .bind(user.id)
    .all<{ owner_id: string; role: string; name: string }>();
  const others: WorkspaceContext["others"] = [];
  if (!ws.isOwn) others.push({ ownerId: user.id, name: await workspaceName(env, user), role: "owner" });
  for (const r of results) {
    if (r.owner_id === ws.owner.id) continue;
    others.push({ ownerId: r.owner_id, name: r.name, role: r.role === "admin" ? "admin" : "member" });
  }
  return { ownerId: ws.owner.id, name: await workspaceName(env, ws.owner), role: ws.role, others };
}

export async function renameWorkspace(env: Env, ownerId: string, raw: string) {
  const name = cleanName(raw);
  if (!name) throw bad("Enter a name.", "workspaceName");
  await env.DB.prepare(
    `INSERT INTO user_preferences (user_id, workspace_name, updated_at) VALUES (?1, ?2, ?3)
     ON CONFLICT(user_id) DO UPDATE SET workspace_name = excluded.workspace_name, updated_at = excluded.updated_at`,
  )
    .bind(ownerId, name, Date.now())
    .run();
}

// ------------------------------------------------------------------------------------------------ team page

const isoMs = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) || 0 : 0);

async function seatsTaken(env: Env, ownerId: string, now: number, exceptEmail?: string) {
  const row = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM workspace_members m JOIN users u ON u.id = m.user_id
              WHERE m.owner_id = ?1 AND u.deleted_at IS NULL) AS members,
            (SELECT COUNT(*) FROM workspace_invites
              WHERE owner_id = ?1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?2
                AND email <> COALESCE(?3, '')) AS invites`,
  )
    .bind(ownerId, now, exceptEmail ?? null)
    .first<{ members: number; invites: number }>();
  return { members: row?.members ?? 0, invites: row?.invites ?? 0 };
}

/** Team page data. Pending invites (addresses) are only shown to the owner. */
export async function getTeam(env: Env, ws: ActingWorkspace, now = Date.now()): Promise<TeamData> {
  const owner = ws.owner;
  const [ownerRow, members, invites, name] = await Promise.all([
    env.DB.prepare(`SELECT created_at FROM users WHERE id = ?1`).bind(owner.id).first<{ created_at: string | number }>(),
    env.DB.prepare(
      `SELECT m.user_id, m.role, m.created_at, u.email, u.name
         FROM workspace_members m JOIN users u ON u.id = m.user_id
        WHERE m.owner_id = ?1 AND u.deleted_at IS NULL ORDER BY m.created_at`,
    )
      .bind(owner.id)
      .all<{ user_id: string; role: string; created_at: number; email: string; name: string | null }>(),
    ws.role === "owner"
      ? env.DB.prepare(
          `SELECT id, email, role, expires_at, created_at FROM workspace_invites
            WHERE owner_id = ?1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?2 ORDER BY created_at`,
        )
          .bind(owner.id, now)
          .all<{ id: string; email: string; role: string; expires_at: number; created_at: number }>()
      : Promise.resolve({ results: [] as { id: string; email: string; role: string; expires_at: number; created_at: number }[] }),
    workspaceName(env, owner),
  ]);
  const list: TeamMember[] = [
    { userId: owner.id, email: owner.email, name: owner.name, role: "owner", joinedAt: isoMs(ownerRow?.created_at) },
    ...members.results.map((m) => ({
      userId: m.user_id,
      email: m.email,
      name: m.name || null,
      role: (m.role === "admin" ? "admin" : "member") as TeamRole,
      joinedAt: m.created_at,
    })),
  ];
  return {
    workspaceName: name,
    members: list,
    invites: invites.results.map(toInvite),
    maxMembers: featureLimits(owner.plan).team.maxMembers,
  };
}

const toInvite = (r: { id: string; email: string; role: string; expires_at: number; created_at: number }): TeamInvite => ({
  id: r.id,
  email: r.email,
  role: r.role === "admin" ? "admin" : "member",
  expiresAt: r.expires_at,
  createdAt: r.created_at,
});

function requireTeams(owner: SessionUser) {
  const team = featureLimits(owner.plan).team;
  if (!team.enabled || team.maxMembers <= 0) throw new AppError(403, "Teams aren't included in your plan.");
  return team;
}

// ------------------------------------------------------------------------------------------------ invites

export async function createInvite(
  env: Env,
  origin: string,
  ws: ActingWorkspace,
  inviter: SessionUser,
  input: { email: unknown; role: string },
  now = Date.now(),
): Promise<TeamInvite> {
  const owner = ws.owner;
  const team = requireTeams(owner);
  const email = normEmail(input.email);
  const role: Exclude<TeamRole, "owner"> = input.role === "admin" ? "admin" : "member";
  if (email === owner.email.toLowerCase()) throw bad("That's your own address. You're already the owner.", "email");

  const member = await env.DB.prepare(
    `SELECT 1 AS x FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.owner_id = ?1 AND u.email = ?2 AND u.deleted_at IS NULL`,
  )
    .bind(owner.id, email)
    .first();
  if (member) throw new AppError(409, "This person is already in your team.", "email");

  const seats = await seatsTaken(env, owner.id, now, email);
  if (seats.members + seats.invites >= team.maxMembers) {
    throw new AppError(409, "Your team is full. Remove someone or cancel an invite first.", "email");
  }
  const sent = await env.DB.prepare(`SELECT COUNT(*) AS n FROM workspace_invites WHERE owner_id = ?1 AND created_at > ?2`)
    .bind(owner.id, now - DAY)
    .first<{ n: number }>();
  if ((sent?.n ?? 0) >= MAX_INVITES_PER_DAY) throw new AppError(429, "You've sent a lot of invites today. Try again tomorrow.");

  const token = randomToken();
  const id = newId("inv", now);
  const expiresAt = now + INVITE_TTL_MS;
  await env.DB.batch([
    // A new invite to the same address replaces the old one (resend).
    env.DB.prepare(
      `UPDATE workspace_invites SET revoked_at = ?3 WHERE owner_id = ?1 AND email = ?2 AND accepted_at IS NULL AND revoked_at IS NULL`,
    ).bind(owner.id, email, now),
    env.DB.prepare(
      `INSERT INTO workspace_invites (id, owner_id, email, role, token_hash, invited_by, expires_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    ).bind(id, owner.id, email, role, await sha256Hex(token), inviter.id, expiresAt, now),
  ]);

  const mail = inviteEmail({
    appName: env.APP_NAME,
    inviterEmail: inviter.email,
    workspaceName: await workspaceName(env, owner),
    role,
    url: `${origin}/invite/${token}`,
    days: INVITE_TTL_MS / DAY,
  });
  const res = await sendEmail(env, { from: { email: env.MAIL_FROM, name: env.APP_NAME }, to: email, ...mail });
  if (!res.ok) {
    await env.DB.prepare(`DELETE FROM workspace_invites WHERE id = ?1`).bind(id).run();
    throw bad("We couldn't send the invite email. Check the address and try again.", "email");
  }
  return toInvite({ id, email, role, expires_at: expiresAt, created_at: now });
}

export async function revokeInvite(env: Env, ownerId: string, inviteId: string, now = Date.now()) {
  const res = await env.DB.prepare(
    `UPDATE workspace_invites SET revoked_at = ?3 WHERE id = ?1 AND owner_id = ?2 AND accepted_at IS NULL AND revoked_at IS NULL`,
  )
    .bind(inviteId, ownerId, now)
    .run();
  if (!res.meta.changes) throw notFound("Invite not found.");
}

/** Accept an invite as the signed-in user. The invited address must be this account's email. */
export async function acceptInvite(env: Env, user: SessionUser, token: unknown, now = Date.now()): Promise<{ ownerId: string }> {
  if (!looksLikeToken(token)) throw notFound("This invite link isn't valid.");
  const inv = await env.DB.prepare(
    `SELECT i.id, i.owner_id, i.email, i.role, i.invited_by, i.expires_at, i.accepted_at, i.revoked_at,
            u.plan, u.deleted_at, COALESCE(u.status, 'active') AS status
       FROM workspace_invites i JOIN users u ON u.id = i.owner_id WHERE i.token_hash = ?1`,
  )
    .bind(await sha256Hex(token))
    .first<{
      id: string;
      owner_id: string;
      email: string;
      role: string;
      invited_by: string;
      expires_at: number;
      accepted_at: number | null;
      revoked_at: number | null;
      plan: string | null;
      deleted_at: number | null;
      status: string;
    }>();
  if (!inv || inv.revoked_at || inv.deleted_at || inv.status !== "active") throw notFound("This invite was cancelled or isn't valid.");
  if (inv.email.toLowerCase() !== user.email.toLowerCase()) {
    throw new AppError(403, "This invite was sent to a different email address. Sign in with that address to accept it.");
  }
  if (inv.owner_id === user.id) throw bad("You can't join your own workspace.");
  const already = await env.DB.prepare(`SELECT 1 AS x FROM workspace_members WHERE owner_id = ?1 AND user_id = ?2`)
    .bind(inv.owner_id, user.id)
    .first();
  if (inv.accepted_at) {
    if (already) return { ownerId: inv.owner_id };
    throw new AppError(410, "This invite has already been used.");
  }
  if (inv.expires_at <= now) throw new AppError(410, "This invite has expired. Ask the owner to send a new one.");
  const team = featureLimits(inv.plan).team;
  if (!team.enabled) throw new AppError(403, "This team isn't available any more.");
  if (!already) {
    const seats = await seatsTaken(env, inv.owner_id, now, inv.email);
    if (seats.members >= team.maxMembers) throw new AppError(409, "This team is full. Ask the owner to make room.");
  }

  // Single use, in one transaction: the member is added by the invite that is still open, then the invite closes. If
  // anything fails, neither happens and the link still works.
  const open = `FROM workspace_invites WHERE id = ?1 AND accepted_at IS NULL AND revoked_at IS NULL`;
  const [, closed] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO workspace_members (owner_id, user_id, role, invited_by, created_at) SELECT ?2, ?3, ?4, ?5, ?6 ${open}
       ON CONFLICT(owner_id, user_id) DO NOTHING`,
    ).bind(inv.id, inv.owner_id, user.id, inv.role === "admin" ? "admin" : "member", inv.invited_by, now),
    env.DB.prepare(`UPDATE workspace_invites SET accepted_at = ?2 WHERE id = ?1 AND accepted_at IS NULL AND revoked_at IS NULL`).bind(inv.id, now),
  ]);
  if (!closed!.meta.changes) throw new AppError(410, "This invite has already been used.");
  return { ownerId: inv.owner_id };
}

// ------------------------------------------------------------------------------------------------ members

export async function setMemberRole(env: Env, ownerId: string, userId: string, role: string) {
  if (userId === ownerId) throw bad("The owner's role can't be changed.");
  const res = await env.DB.prepare(`UPDATE workspace_members SET role = ?3 WHERE owner_id = ?1 AND user_id = ?2`)
    .bind(ownerId, userId, role === "admin" ? "admin" : "member")
    .run();
  if (!res.meta.changes) throw notFound("Member not found.");
}

/** The owner removes anyone; an admin or member can only remove themselves (leave the team). */
export async function removeMember(env: Env, ws: ActingWorkspace, actorId: string, userId: string) {
  if (userId === ws.owner.id) throw bad("The owner can't be removed from their own workspace.");
  if (ws.role !== "owner" && userId !== actorId) throw new AppError(403, "Only the workspace owner can remove people.");
  const res = await env.DB.prepare(`DELETE FROM workspace_members WHERE owner_id = ?1 AND user_id = ?2`).bind(ws.owner.id, userId).run();
  if (!res.meta.changes) throw notFound("Member not found.");
}
