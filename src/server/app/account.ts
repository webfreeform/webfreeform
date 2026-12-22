import { destroyAllSessions, type SessionUser } from "../auth/session";
import type { Env } from "../env";
import { GRACE_PERIOD_DAYS } from "../purge";
import { workspaceContext, type ActingWorkspace } from "../team";
import { AppError, optText } from "./errors";
import { invalidateOwnerForms, listForms } from "./forms";
import { currentMonth, getPlan, getUsage } from "./plans";
import { stopRenewalsForDeletion } from "../billing";
import { availability } from "../integrations/availability";
import { featureLimits } from "./features";
import type { DashboardData, MeData, Preferences, SuppressionEntry } from "./types";

const DAY_MS = 86_400_000;

/** The Google profile picture, if it is one: the dashboard CSP allows images from googleusercontent.com only. */
export function profileImage(url: string | null | undefined): string | null {
  return url && /^https:\/\/[a-z0-9-]+\.googleusercontent\.com\/[^\s"'<>]+$/i.test(url) ? url : null;
}

/**
 * /me. `user` is the signed-in user (profile, providers); plan, usage and feature gates come from the owner of
 * the selected workspace, because those are the limits the dashboard acts under.
 */
export async function getMe(env: Env, user: SessionUser, ws: ActingWorkspace = { owner: user, role: "owner", isOwn: true }): Promise<MeData> {
  const o = ws.owner;
  const [self, ownerRow] = await Promise.all([
    env.DB.prepare(`SELECT created_at, image FROM users WHERE id = ?1`).bind(user.id).first<{ created_at: string; image: string | null }>(),
    env.DB.prepare(`SELECT submission_limit_override FROM users WHERE id = ?1`).bind(o.id).first<{ submission_limit_override: number | null }>(),
  ]);
  const [plan, usage, accounts, workspace] = await Promise.all([
    getPlan(env, o.plan, ownerRow?.submission_limit_override ?? null),
    getUsage(env, o.id),
    env.DB.prepare(`SELECT DISTINCT provider_id FROM accounts WHERE user_id = ?1`).bind(user.id).all<{ provider_id: string }>(),
    workspaceContext(env, user, ws),
  ]);
  return {
    user: { id: user.id, email: user.email, name: user.name, image: profileImage(self?.image), createdAt: self ? Date.parse(self.created_at) : 0, siteAdmin: user.role === "admin" },
    providers: accounts.results.map((a) => a.provider_id).filter((p) => p !== "credential"),
    plan: {
      id: plan.id,
      name: plan.name,
      monthlySubmissions: plan.monthlySubmissions,
      recipientsPerForm: plan.recipientsPerForm,
      maxForms: plan.maxForms,
      defaultRetentionDays: plan.defaultRetentionDays,
    },
    usage,
    features: featureLimits(plan.id),
    availability: availability(env),
    workspace,
  };
}

export async function getDashboard(env: Env, ownerId: string): Promise<DashboardData> {
  const [forms, usage] = await Promise.all([listForms(env, ownerId), getUsage(env, ownerId, currentMonth())]);
  const total = forms.reduce((n, f) => n + f.submissionCount, 0);
  const spam = forms.reduce((n, f) => n + f.spamCount, 0);
  return { stats: { thisMonth: usage.submissions, total, spamBlocked: spam, forms: forms.length }, forms: forms.slice(0, 10) };
}

export async function updateProfile(env: Env, userId: string, input: { name?: unknown }) {
  // Better Auth's users.name is NOT NULL and its timestamps are ISO text.
  const name = optText(input.name, 80, "name") ?? "";
  await env.DB.prepare(`UPDATE users SET name = ?2, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NULL`)
    .bind(userId, name, new Date().toISOString())
    .run();
}

/** Deletion request: mark the account, stop its forms at once, sign out everywhere. The purge job removes data later. */
export async function deleteAccount(env: Env, user: { id: string; email: string }, confirmEmail: string) {
  if (confirmEmail.trim().toLowerCase() !== user.email.toLowerCase()) {
    throw new AppError(400, "Type your account email to confirm.", "confirmEmail");
  }
  const now = Date.now();
  await env.DB.prepare(`UPDATE users SET deleted_at = ?2, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NULL`)
    .bind(user.id, now, new Date(now).toISOString())
    .run();
  await invalidateOwnerForms(env, user.id); // loadForm() ignores owners with deleted_at
  await destroyAllSessions(env, user.id);
  await stopRenewalsForDeletion(env, user.id); // a paid plan runs out at the end of its period; no more charges
}

/** Shown on the restore screen (the 410 body of every dashboard call while the account waits for deletion). */
export function pendingDeletionMessage(deletedAt: number): string {
  const when = new Date(deletedAt + GRACE_PERIOD_DAYS * DAY_MS).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  return `This account is set to be deleted on ${when}.`;
}

/**
 * Cancel a deletion request inside the grace period. Reaching this route needs a session, and deleteAccount
 * destroyed every session, so the caller has just signed in again by email link or Google (re-auth).
 */
export async function restoreAccount(env: Env, userId: string, now = Date.now()) {
  const row = await env.DB.prepare(`SELECT deleted_at FROM users WHERE id = ?1`).bind(userId).first<{ deleted_at: number | null }>();
  if (!row) throw new AppError(404, "Account not found.");
  if (!row.deleted_at) return; // already restored (double click, second tab)
  const res = await env.DB.prepare(`UPDATE users SET deleted_at = NULL, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NOT NULL AND deleted_at > ?2`)
    .bind(userId, now - GRACE_PERIOD_DAYS * DAY_MS, new Date(now).toISOString())
    .run();
  if (!res.meta.changes) throw new AppError(410, "The 30 days to restore this account have passed.");
  await invalidateOwnerForms(env, userId); // forms accept submissions again
}

// ------------------------------------------------------------------------------------------------ preferences

export const DEFAULT_PREFERENCES: Preferences = { timezone: null, monthlyReport: true, quotaAlerts: true };

export async function getPreferences(env: Env, userId: string): Promise<Preferences> {
  const row = await env.DB.prepare(`SELECT timezone, monthly_report, quota_alerts FROM user_preferences WHERE user_id = ?1`)
    .bind(userId)
    .first<{ timezone: string | null; monthly_report: number; quota_alerts: number }>();
  if (!row) return { ...DEFAULT_PREFERENCES };
  return { timezone: row.timezone, monthlyReport: row.monthly_report === 1, quotaAlerts: row.quota_alerts === 1 };
}

/** Partial update; keys left out keep their value. `patch` is already validated (preferencesSchema). */
export async function updatePreferences(env: Env, userId: string, patch: Partial<Preferences>): Promise<Preferences> {
  const next = { ...(await getPreferences(env, userId)), ...patch };
  await env.DB.prepare(
    `INSERT INTO user_preferences (user_id, timezone, monthly_report, quota_alerts, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(user_id) DO UPDATE SET timezone = excluded.timezone, monthly_report = excluded.monthly_report,
            quota_alerts = excluded.quota_alerts, updated_at = excluded.updated_at`,
  )
    .bind(userId, next.timezone, next.monthlyReport ? 1 : 0, next.quotaAlerts ? 1 : 0, Date.now())
    .run();
  return next;
}

// ------------------------------------------------------------------------------------------------ suppressions

const GLOBAL_REASON: Record<string, SuppressionEntry["reason"]> = {
  hard_bounce: "bounced",
  soft_bounce: "bounced",
  invalid: "bounced",
  complaint: "complained",
  manual: "suppressed",
};

/**
 * Addresses this workspace's mail won't reach, and why. Only addresses the owner already holds: their linked
 * emails (owner-level and per-form unsubscribes, bounces, complaints, and global suppressions of those same
 * addresses) and submitters of their own forms who blocked the autoresponder. Never the global list itself.
 */
export async function listSuppressions(env: Env, ownerId: string, now = Date.now()): Promise<SuppressionEntry[]> {
  const [addresses, perForm, global, autoresponder] = await Promise.all([
    env.DB.prepare(
      `SELECT email, unsubscribed_at, bounced_at, complained_at FROM recipient_addresses
        WHERE owner_id = ?1 AND (unsubscribed_at IS NOT NULL OR bounced_at IS NOT NULL OR complained_at IS NOT NULL)`,
    )
      .bind(ownerId)
      .all<{ email: string; unsubscribed_at: number | null; bounced_at: number | null; complained_at: number | null }>(),
    env.DB.prepare(
      `SELECT a.email, fr.form_id, fr.unsubscribed_at FROM form_recipients fr
         JOIN recipient_addresses a ON a.id = fr.address_id JOIN forms f ON f.id = fr.form_id
        WHERE f.owner_id = ?1 AND f.deleted_at IS NULL AND fr.unsubscribed_at IS NOT NULL`,
    )
      .bind(ownerId)
      .all<{ email: string; form_id: string; unsubscribed_at: number }>(),
    env.DB.prepare(
      `SELECT s.email, s.reason, s.created_at FROM suppressions s
        -- Verified addresses only: otherwise adding any address (unverified) would reveal whether it is on the
        -- platform-wide list and why (another tenant's complaint or bounce). Security review.
        WHERE s.email IN (SELECT email FROM recipient_addresses WHERE owner_id = ?1 AND verified_at IS NOT NULL)
          AND (s.expires_at IS NULL OR s.expires_at > ?2)`,
    )
      .bind(ownerId, now)
      .all<{ email: string; reason: string; created_at: number }>(),
    // WP1 records a skipped autoresponse with a reason such as 'suppressed' or 'blocked'; the address comes from
    // the owner's own submission, so nothing new is revealed.
    env.DB.prepare(
      `SELECT s.email, a.form_id, MAX(a.created_at) AS since FROM autoresponder_sends a
         JOIN submissions s ON s.id = a.submission_id
        WHERE a.owner_id = ?1 AND a.status = 'skipped' AND (a.reason LIKE 'suppress%' OR a.reason LIKE 'block%')
          AND s.email IS NOT NULL AND s.owner_id = ?1
        GROUP BY lower(s.email), a.form_id ORDER BY since DESC LIMIT 200`,
    )
      .bind(ownerId)
      .all<{ email: string; form_id: string; since: number }>(),
  ]);

  const out = new Map<string, SuppressionEntry>();
  const add = (e: SuppressionEntry) => {
    const key = `${e.email.toLowerCase()}|${e.formId ?? ""}`;
    const prev = out.get(key);
    if (!prev || e.since > prev.since) out.set(key, e);
  };
  for (const a of addresses.results) {
    if (a.complained_at) add({ email: a.email, reason: "complained", formId: null, since: a.complained_at });
    else if (a.bounced_at) add({ email: a.email, reason: "bounced", formId: null, since: a.bounced_at });
    else if (a.unsubscribed_at) add({ email: a.email, reason: "unsubscribed", formId: null, since: a.unsubscribed_at });
  }
  for (const g of global.results) {
    const key = `${g.email.toLowerCase()}|`;
    if (!out.has(key)) add({ email: g.email, reason: GLOBAL_REASON[g.reason] ?? "suppressed", formId: null, since: g.created_at });
  }
  for (const f of perForm.results) add({ email: f.email, reason: "unsubscribed", formId: f.form_id, since: f.unsubscribed_at });
  for (const r of autoresponder.results) add({ email: r.email, reason: "autoresponder_blocked", formId: r.form_id, since: r.since });
  return [...out.values()].sort((a, b) => b.since - a.since);
}
