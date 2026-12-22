import type { Env } from "../env";
import { idAt, newId } from "../ids";
import { LIMITS, looksLikeEmail, oneLine, RESERVED } from "../parse";
import { AppError, bad, notFound } from "./errors";
import { featureLimits, type TeamRole } from "./features";
import { assertFormOwner } from "./forms";
import { LEAD_STATUSES, type FormInsights, type LeadStatus, type SubmissionNote } from "./types";

/**
 * Inbox upgrade (W1-C, docs/plan/12-full-parity-roadmap.md): star, archive and read flags, lead tracking, editing a
 * submission, internal notes and the per-form Insights card. Every query is scoped to the workspace owner
 * (owner(c).id) and the form, exactly like app/submissions.ts.
 *
 * Who may do what (route roles in src/server/team.ts; the note author check is here):
 *   owner, admin : everything below
 *   member       : read everything, add notes, delete their own notes
 */

export const NOTE_MAX = 2000;
export const NOTES_PER_SUBMISSION = 100;
const SUB_ID_RE = /^sub_[0-9A-Z]{26}$/;
const NOTE_ID_RE = /^note_[0-9A-Z]{26}$/;
const USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DAY = 86_400_000;

/**
 * SQL: the submissions named in ?3 (a JSON array of ids) that sit under form ?1 of owner ?2. One bound value whatever
 * the number of ids (D1 allows 100 per query), and the "+" keeps the form and owner as plain checks: without it
 * SQLite reads every row of the form to find these few.
 */
export const PICKED_SQL = `+form_id = ?1 AND +owner_id = ?2 AND id IN (SELECT value FROM json_each(?3))`;

async function planOf(env: Env, ownerId: string) {
  const row = await env.DB.prepare(`SELECT plan FROM users WHERE id = ?1`).bind(ownerId).first<{ plan: string | null }>();
  return featureLimits(row?.plan).inbox;
}

const FEATURE_OFF = "This isn't included in your plan.";

// ------------------------------------------------------------------------------------------------ flags

export interface FlagPatch {
  starred?: boolean;
  archived?: boolean;
  read?: boolean;
}

/** Star/unstar, archive/unarchive and mark read/unread, for up to 100 submissions at once. */
export async function setFlags(env: Env, ownerId: string, formId: string, ids: string[], patch: FlagPatch, now = Date.now()) {
  await assertFormOwner(env, ownerId, formId);
  const list = [...new Set(ids)].filter((id) => SUB_ID_RE.test(id)).slice(0, 100);
  if (list.length === 0) return { changed: 0 };
  if (patch.starred === undefined && patch.archived === undefined && patch.read === undefined) throw bad("Nothing to change.");
  const b = (v: boolean | undefined) => (v === undefined ? null : v ? 1 : 0);
  const { results } = await env.DB.prepare(
    `UPDATE submissions
        SET is_starred = COALESCE(?4, is_starred),
            archived_at = CASE WHEN ?5 IS NULL THEN archived_at WHEN ?5 = 1 THEN COALESCE(archived_at, ?7) ELSE NULL END,
            is_read = COALESCE(?6, is_read)
      WHERE ${PICKED_SQL} RETURNING id`,
  )
    .bind(formId, ownerId, JSON.stringify(list), b(patch.starred), b(patch.archived), b(patch.read), now)
    .all<{ id: string }>();
  return { changed: results.length };
}

// ------------------------------------------------------------------------------------------------ edit and lead

export interface SubmissionPatch {
  /** New values for existing fields (by name). Fields can't be added or removed here. */
  fields?: Record<string, string>;
  leadStatus?: LeadStatus | null;
  assigneeUserId?: string | null;
  /** 'YYYY-MM-DD' or null. */
  followUpAt?: string | null;
}

export interface Editor {
  id: string;
  name: string | null;
  email: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function validDate(v: string): boolean {
  if (!DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** The workspace owner or one of its members. */
async function isWorkspaceUser(env: Env, ownerId: string, userId: string) {
  if (userId === ownerId) return true;
  if (!USER_ID_RE.test(userId)) return false;
  const row = await env.DB.prepare(
    `SELECT 1 AS x FROM workspace_members m JOIN users u ON u.id = m.user_id
      WHERE m.owner_id = ?1 AND m.user_id = ?2 AND u.deleted_at IS NULL`,
  )
    .bind(ownerId, userId)
    .first();
  return !!row;
}

const editorName = (e: Editor) => oneLine(e.name || e.email, 80) || "someone";

/**
 * Edit field values and/or lead tracking. Field edits keep the /submit limits (parse.ts LIMITS), set edited_at
 * and add an automatic note naming the changed fields (never their values). The email and name columns used by
 * the list and Reply follow the edited `email` and `name` fields.
 */
export async function updateSubmission(env: Env, ownerId: string, formId: string, id: string, patch: SubmissionPatch, editor: Editor, now = Date.now()) {
  await assertFormOwner(env, ownerId, formId);
  if (!SUB_ID_RE.test(id)) throw notFound("Submission not found.");
  const gates = await planOf(env, ownerId);
  const leadTouched = patch.leadStatus !== undefined || patch.assigneeUserId !== undefined || patch.followUpAt !== undefined;
  if (leadTouched && !gates.leads) throw new AppError(403, FEATURE_OFF);
  if (patch.fields !== undefined && !gates.edit) throw new AppError(403, FEATURE_OFF);

  const row = await env.DB.prepare(`SELECT fields FROM submissions WHERE id = ?1 AND form_id = ?2 AND owner_id = ?3`)
    .bind(id, formId, ownerId)
    .first<{ fields: string }>();
  if (!row) throw notFound("Submission not found.");

  if (patch.leadStatus !== undefined && patch.leadStatus !== null && !LEAD_STATUSES.includes(patch.leadStatus)) throw bad("Choose a lead status.", "leadStatus");
  if (patch.followUpAt !== undefined && patch.followUpAt !== null && !validDate(patch.followUpAt)) throw bad("Enter a date.", "followUpAt");
  if (patch.assigneeUserId !== undefined && patch.assigneeUserId !== null && !(await isWorkspaceUser(env, ownerId, patch.assigneeUserId))) {
    throw bad("Choose someone in this workspace.", "assigneeUserId");
  }

  const stmts: D1PreparedStatement[] = [];
  let changed: string[] = [];
  if (patch.fields !== undefined) {
    let current: Record<string, string> = {};
    try {
      current = JSON.parse(row.fields) as Record<string, string>;
    } catch {
      /* keep empty */
    }
    const next: Record<string, string> = { ...current };
    for (const [name, value] of Object.entries(patch.fields)) {
      if (!Object.hasOwn(current, name) || RESERVED.has(name.toLowerCase())) throw bad(`There is no field called "${name.slice(0, 60)}".`, "fields");
      if (typeof value !== "string") throw bad("Field values must be text.", "fields");
      if (value.length > LIMITS.maxValueLength) throw bad(`Keep each value under ${LIMITS.maxValueLength.toLocaleString("en-GB")} characters.`, "fields");
      if (String(current[name]) !== value) {
        next[name] = value;
        changed.push(name);
      }
    }
    const utf8 = new TextEncoder();
    let bytes = 0;
    for (const [k, v] of Object.entries(next)) bytes += utf8.encode(k).byteLength + utf8.encode(String(v)).byteLength;
    if (bytes > LIMITS.maxFieldsBytes) throw bad("The submission would be too large.", "fields");
    if (changed.length > 0) {
      const email = next.email ?? next.Email ?? null;
      const name = next.name ? oneLine(String(next.name), 120) || null : null;
      const touchesEmail = changed.some((k) => k === "email" || k === "Email");
      const touchesName = changed.includes("name");
      stmts.push(
        env.DB.prepare(
          `UPDATE submissions SET fields = ?4, edited_at = ?5,
                  email = CASE WHEN ?6 = 1 THEN ?7 ELSE email END,
                  sender_name = CASE WHEN ?8 = 1 THEN ?9 ELSE sender_name END
            WHERE id = ?1 AND form_id = ?2 AND owner_id = ?3`,
        ).bind(id, formId, ownerId, JSON.stringify(next), now, touchesEmail ? 1 : 0, email && looksLikeEmail(String(email)) ? String(email) : null, touchesName ? 1 : 0, name),
      );
      const list = changed.map((k) => oneLine(k, 60)).join(", ");
      const body = `Edited by ${editorName(editor)}: ${list}`.slice(0, NOTE_MAX);
      stmts.push(
        env.DB.prepare(
          `INSERT INTO submission_notes (id, submission_id, form_id, author_user_id, body, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
        ).bind(newId("note", now), id, formId, editor.id, body, now),
      );
    }
  }
  if (leadTouched) {
    const keep = (v: unknown) => (v === undefined ? 1 : 0);
    stmts.push(
      env.DB.prepare(
        `UPDATE submissions
            SET lead_status = CASE WHEN ?4 = 1 THEN lead_status ELSE ?5 END,
                assignee_user_id = CASE WHEN ?6 = 1 THEN assignee_user_id ELSE ?7 END,
                follow_up_at = CASE WHEN ?8 = 1 THEN follow_up_at ELSE ?9 END
          WHERE id = ?1 AND form_id = ?2 AND owner_id = ?3`,
      ).bind(
        id, formId, ownerId,
        keep(patch.leadStatus), patch.leadStatus ?? null,
        keep(patch.assigneeUserId), patch.assigneeUserId ?? null,
        keep(patch.followUpAt), patch.followUpAt ?? null,
      ),
    );
  }
  if (stmts.length) await env.DB.batch(stmts);
  return { changedFields: changed };
}

// ------------------------------------------------------------------------------------------------ notes

export interface NoteViewer {
  userId: string;
  role: TeamRole;
}

const canDelete = (viewer: NoteViewer, author: string | null) => viewer.role !== "member" || (author !== null && author === viewer.userId);

/** A submission's notes, oldest first (at most NOTES_PER_SUBMISSION). Empty when the plan has no notes. */
export async function listNotes(env: Env, ownerId: string, submissionId: string, viewer: NoteViewer): Promise<SubmissionNote[]> {
  if (!(await planOf(env, ownerId)).notes) return [];
  const { results } = await env.DB.prepare(
    `SELECT n.id, n.body, n.created_at, n.author_user_id, COALESCE(NULLIF(u.name, ''), u.email) AS author_name
       FROM submission_notes n
       JOIN submissions s ON s.id = n.submission_id AND s.form_id = n.form_id AND s.owner_id = ?1
       LEFT JOIN users u ON u.id = n.author_user_id AND u.deleted_at IS NULL
      WHERE n.submission_id = ?2
      ORDER BY n.created_at, n.id LIMIT ?3`,
  )
    .bind(ownerId, submissionId, NOTES_PER_SUBMISSION)
    .all<{ id: string; body: string; created_at: number; author_user_id: string | null; author_name: string | null }>();
  return results.map((r) => ({
    id: r.id,
    body: r.body,
    createdAt: r.created_at,
    authorUserId: r.author_name ? r.author_user_id : null,
    authorName: r.author_name,
    canDelete: canDelete(viewer, r.author_user_id),
  }));
}

/** Clean a note: control characters (except new lines and tabs) and bidi overrides removed, trimmed. */
export function cleanNote(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function addNote(env: Env, ownerId: string, formId: string, submissionId: string, author: Editor, raw: string, viewer: NoteViewer, now = Date.now()) {
  await assertFormOwner(env, ownerId, formId);
  if (!(await planOf(env, ownerId)).notes) throw new AppError(403, FEATURE_OFF);
  const body = cleanNote(raw);
  if (!body) throw bad("Write a note first.", "body");
  if (body.length > NOTE_MAX) throw bad(`Keep notes under ${NOTE_MAX.toLocaleString("en-GB")} characters.`, "body");
  if (!SUB_ID_RE.test(submissionId)) throw notFound("Submission not found.");
  const sub = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM submission_notes WHERE submission_id = ?1) AS n FROM submissions WHERE id = ?1 AND form_id = ?2 AND owner_id = ?3`,
  )
    .bind(submissionId, formId, ownerId)
    .first<{ n: number }>();
  if (!sub) throw notFound("Submission not found.");
  if (sub.n >= NOTES_PER_SUBMISSION) throw bad(`A submission can have up to ${NOTES_PER_SUBMISSION} notes. Delete an old one first.`, "body");
  const id = newId("note", now);
  await env.DB.prepare(`INSERT INTO submission_notes (id, submission_id, form_id, author_user_id, body, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
    .bind(id, submissionId, formId, author.id, body, now)
    .run();
  return { id, body, createdAt: now, authorUserId: author.id, authorName: author.name || author.email, canDelete: canDelete(viewer, author.id) } satisfies SubmissionNote;
}

export async function deleteNote(env: Env, ownerId: string, formId: string, submissionId: string, noteId: string, viewer: NoteViewer) {
  await assertFormOwner(env, ownerId, formId);
  if (!NOTE_ID_RE.test(noteId) || !SUB_ID_RE.test(submissionId)) throw notFound("Note not found.");
  const note = await env.DB.prepare(
    `SELECT n.author_user_id FROM submission_notes n
       JOIN submissions s ON s.id = n.submission_id AND s.owner_id = ?3
      WHERE n.id = ?1 AND n.submission_id = ?2 AND n.form_id = ?4`,
  )
    .bind(noteId, submissionId, ownerId, formId)
    .first<{ author_user_id: string | null }>();
  if (!note) throw notFound("Note not found.");
  if (!canDelete(viewer, note.author_user_id)) throw new AppError(403, "You can only delete your own notes.");
  await env.DB.prepare(`DELETE FROM submission_notes WHERE id = ?1 AND form_id = ?2`).bind(noteId, formId).run();
}

// ------------------------------------------------------------------------------------------------ insights

/** Rows read per insights call at most (newest first): bounds the cost on very busy forms. */
export const INSIGHTS_CLEAN_CAP = 20_000;
export const INSIGHTS_SPAM_CAP = 5_000;
export const INSIGHTS_DAYS = 30;

/**
 * Submissions per day for the last 30 days (in the caller's time zone, `tzOffsetMin` minutes east of UTC), the top
 * countries and the top sources. Two bounded scans of the form's index range; grouping runs in SQL.
 */
export async function getInsights(env: Env, ownerId: string, formId: string, tzOffsetMin: number, now = Date.now()): Promise<FormInsights> {
  await assertFormOwner(env, ownerId, formId);
  if (!(await planOf(env, ownerId)).insights) throw new AppError(403, FEATURE_OFF);
  const off = Math.max(-840, Math.min(840, Math.round(tzOffsetMin))) * 60_000;
  const today = Math.floor((now + off) / DAY);
  const firstDay = today - (INSIGHTS_DAYS - 1);
  const lower = idAt("sub", firstDay * DAY - off);
  const src = `lower(COALESCE(json_extract(source_meta, '$.utm_source'), json_extract(source_meta, '$.referrer_host')))`;
  const [clean, spam] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT CAST((created_at + ?3) / 86400000 AS INTEGER) AS d, country, src, COUNT(*) AS n
         FROM (SELECT created_at, country, ${src} AS src FROM submissions
                WHERE form_id = ?1 AND is_spam = 0 AND id >= ?2 ORDER BY id DESC LIMIT ?4)
        GROUP BY d, country, src`,
    ).bind(formId, lower, off, INSIGHTS_CLEAN_CAP),
    env.DB.prepare(
      `SELECT CAST((created_at + ?3) / 86400000 AS INTEGER) AS d, COUNT(*) AS n
         FROM (SELECT created_at FROM submissions WHERE form_id = ?1 AND is_spam = 1 AND id >= ?2 ORDER BY id DESC LIMIT ?4)
        GROUP BY d`,
    ).bind(formId, lower, off, INSIGHTS_SPAM_CAP),
  ]);
  const days = Array.from({ length: INSIGHTS_DAYS }, (_, i) => ({
    date: new Date((firstDay + i) * DAY).toISOString().slice(0, 10),
    clean: 0,
    spam: 0,
  }));
  const countries = new Map<string, number>();
  const sources = new Map<string, number>();
  let direct = 0;
  let totalClean = 0;
  let totalSpam = 0;
  for (const r of clean!.results as { d: number; country: string | null; src: string | null; n: number }[]) {
    const i = Number(r.d) - firstDay;
    if (i < 0 || i >= INSIGHTS_DAYS) continue;
    const n = Number(r.n);
    days[i]!.clean += n;
    totalClean += n;
    const c = r.country && /^[A-Z]{2}$/.test(r.country) && r.country !== "XX" && r.country !== "T1" ? r.country : null;
    if (c) countries.set(c, (countries.get(c) ?? 0) + n);
    if (r.src) sources.set(r.src, (sources.get(r.src) ?? 0) + n);
    else direct += n;
  }
  for (const r of spam!.results as { d: number; n: number }[]) {
    const i = Number(r.d) - firstDay;
    if (i < 0 || i >= INSIGHTS_DAYS) continue;
    days[i]!.spam += Number(r.n);
    totalSpam += Number(r.n);
  }
  const top = (m: Map<string, number>) =>
    [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5);
  return {
    days,
    countries: top(countries).map(([country, count]) => ({ country, count })),
    sources: top(sources).map(([source, count]) => ({ source, count })),
    direct,
    totals: { clean: totalClean, spam: totalSpam },
    capped: totalClean >= INSIGHTS_CLEAN_CAP || totalSpam >= INSIGHTS_SPAM_CAP,
  };
}
