import type { Env } from "../env";
import { expiresAtForForm } from "../retention";
import { bad, notFound } from "./errors";
import { listSubmissionAttachments } from "../uploads";
import { assertFormOwner } from "./forms";
import type { InboxShow, LeadStatus, SubmissionDetail, SubmissionListItem, SubmissionPage } from "./types";
import { idAt } from "../ids";
import { listNotes, PICKED_SQL, type NoteViewer } from "./inbox";
import { parseSourceMeta } from "../source";

export const PAGE_SIZE = 50;
const SEARCH_WINDOW = 2000; // rows scanned per search page (07-database-review.md)
const TOP_CURSOR = "sub_~"; // sorts after every sub_<ULID>

function preview(fieldsJson: string): string {
  try {
    const f = JSON.parse(fieldsJson) as Record<string, string>;
    const msg = f.message ?? f.Message ?? Object.values(f).find((v) => typeof v === "string" && v.length > 0) ?? "";
    return String(msg).replace(/\s+/g, " ").slice(0, 140);
  } catch {
    return "";
  }
}

function listFields(fieldsJson: string): [string, string][] {
  try {
    return Object.entries(JSON.parse(fieldsJson) as Record<string, unknown>)
      .slice(0, 30)
      .map(([k, v]) => [k, String(v).slice(0, 200)]);
  } catch {
    return [];
  }
}

const cursorOk = (c: string | undefined) => (c && /^sub_[0-9A-Z]{26}$/.test(c) ? c : TOP_CURSOR);

/** Escape LIKE wildcards; D1 caps LIKE patterns at 50 bytes, so the term is capped at 45 bytes after escaping. */
export function likePattern(q: string): string | null {
  const escaped = q.trim().replace(/[\\%_]/g, (c) => `\\${c}`);
  if (!escaped) return null;
  const bytes = new TextEncoder().encode(escaped);
  if (bytes.length > 45) throw bad("Search for at most 40 characters.", "q");
  return `%${escaped}%`;
}

/** W1-C filters, combined with the search term. Everything but the date range runs inside the 2,000-row window. */
export interface ListFilters {
  /** Inbox only (the Spam folder ignores it): all (not archived), unread, starred, archived. */
  show?: InboxShow;
  /** Submitted at or after this time (ms). */
  from?: number;
  /** Submitted before this time (ms). */
  to?: number;
  /** "Field contains": the field name and the text (empty text = the field has any value). */
  field?: string;
  fieldQ?: string;
  /** A lead status, or "none" for submissions without one. */
  lead?: LeadStatus | "none";
  /** A user id, or "none" for unassigned submissions. */
  assignee?: string;
}

const LIST_COLS = `s.id, s.created_at, s.is_spam, s.spam_reason, s.is_read, s.email, s.sender_name, s.subject, s.fields,
       s.is_starred, s.archived_at, s.lead_status, s.assignee_user_id, s.follow_up_at`;

export async function listSubmissions(
  env: Env,
  ownerId: string,
  formId: string,
  opts: { spam: boolean; cursor?: string; q?: string } & ListFilters,
): Promise<SubmissionPage> {
  await assertFormOwner(env, ownerId, formId);
  const spam = opts.spam ? 1 : 0;
  const show: InboxShow = opts.spam ? "all" : (opts.show ?? "all");
  let upper = cursorOk(opts.cursor);
  if (opts.to !== undefined) {
    const bound = idAt("sub", opts.to);
    if (bound < upper) upper = bound;
  }
  const lower = opts.from !== undefined ? idAt("sub", opts.from) : "sub_";

  // Residual conditions: checked row by row inside the window, never as an unbounded scan.
  const residual: string[] = [];
  const params: unknown[] = [];
  const p = (v: unknown) => (params.push(v), `?${params.length + 7}`);
  if (show === "unread") residual.push("s.is_read = 0");
  if (show === "starred") residual.push("s.is_starred = 1");
  if (show === "archived") residual.push("s.archived_at IS NOT NULL");
  const pattern = opts.q ? likePattern(opts.q) : null;
  if (pattern) {
    const n = p(pattern);
    residual.push(`(s.fields LIKE ${n} ESCAPE '\\' OR s.email LIKE ${n} ESCAPE '\\' OR s.subject LIKE ${n} ESCAPE '\\')`);
  }
  const field = opts.field?.trim();
  if (field) {
    const fp = opts.fieldQ ? likePattern(opts.fieldQ) : null;
    residual.push(
      fp
        ? `EXISTS (SELECT 1 FROM json_each(s.fields) j WHERE j.key = ${p(field)} AND j.value LIKE ${p(fp)} ESCAPE '\\')`
        : `EXISTS (SELECT 1 FROM json_each(s.fields) j WHERE j.key = ${p(field)} AND j.value <> '')`,
    );
  }
  if (opts.lead) residual.push(opts.lead === "none" ? "s.lead_status IS NULL" : `s.lead_status = ${p(opts.lead)}`);
  if (opts.assignee) residual.push(opts.assignee === "none" ? "s.assignee_user_id IS NULL" : `s.assignee_user_id = ${p(opts.assignee)}`);

  // Not archived: the partial index idx_submissions_form_live (0013) keeps the default view a plain range scan.
  const live = !opts.spam && show !== "archived" ? " AND archived_at IS NULL" : "";

  let rows: Record<string, any>[];
  let nextCursor: string | null = null;
  let scannedToEnd = true;
  // "+owner_id": a plain check. As an index choice it would read the whole account instead of this form.

  if (residual.length === 0) {
    const { results } = await env.DB.prepare(
      `SELECT ${LIST_COLS} FROM submissions s
        WHERE form_id = ?1 AND +owner_id = ?2 AND is_spam = ?3 AND id < ?4 AND id >= ?5${live}
        ORDER BY id DESC LIMIT ?6`,
    )
      .bind(formId, ownerId, spam, upper, lower, PAGE_SIZE + 1)
      .all<Record<string, any>>();
    rows = results.slice(0, PAGE_SIZE);
    if (results.length > PAGE_SIZE) nextCursor = rows[rows.length - 1]!.id;
  } else {
    const window = `SELECT seq, id FROM submissions WHERE form_id = ?1 AND is_spam = ?3 AND id < ?4 AND id >= ?5${live} ORDER BY id DESC LIMIT ?6`;
    const [found, win] = await env.DB.batch<Record<string, any>>([
      env.DB.prepare(
        `SELECT ${LIST_COLS} FROM submissions s
          WHERE s.seq IN (SELECT seq FROM (${window}))
            AND +s.owner_id = ?2 AND ${residual.join(" AND ")}
          ORDER BY s.id DESC LIMIT ?7`,
      ).bind(formId, ownerId, spam, upper, lower, SEARCH_WINDOW, PAGE_SIZE + 1, ...params),
      env.DB.prepare(
        `SELECT min(id) AS min_id, count(*) AS n FROM
           (SELECT id FROM submissions WHERE form_id = ?1 AND is_spam = ?2 AND id < ?3 AND id >= ?4${live} ORDER BY id DESC LIMIT ?5)`,
      ).bind(formId, spam, upper, lower, SEARCH_WINDOW),
    ]);
    const results = found!.results;
    rows = results.slice(0, PAGE_SIZE);
    const w = win!.results[0] as { min_id: string | null; n: number } | undefined;
    if (results.length > PAGE_SIZE) nextCursor = rows[rows.length - 1]!.id;
    else if (w && w.n >= SEARCH_WINDOW && w.min_id) {
      nextCursor = w.min_id; // nothing more in this window, but older rows remain: "keep searching older"
      scannedToEnd = false;
    }
  }

  const items: SubmissionListItem[] = rows.map((r) => ({
    id: r.id,
    createdAt: r.created_at,
    isSpam: r.is_spam === 1,
    spamReason: r.spam_reason,
    isRead: r.is_read === 1,
    email: r.email,
    senderName: r.sender_name,
    subject: r.subject,
    preview: preview(r.fields),
    fields: listFields(r.fields),
    isStarred: r.is_starred === 1,
    archivedAt: r.archived_at ?? null,
    leadStatus: r.lead_status ?? null,
    assigneeUserId: r.assignee_user_id ?? null,
    followUpAt: r.follow_up_at ?? null,
  }));
  return { items, nextCursor, searchWindowExhausted: !scannedToEnd };
}

export async function getSubmission(
  env: Env,
  ownerId: string,
  formId: string,
  id: string,
  viewer?: NoteViewer,
): Promise<SubmissionDetail> {
  const r = await env.DB.prepare(
    `SELECT id, created_at, is_spam, spam_reason, is_read, email, sender_name, subject, site_url, user_agent, country, ip_address, fields, attachments,
            is_starred, archived_at, lead_status, assignee_user_id, follow_up_at, edited_at, source_meta
       FROM submissions WHERE id = ?1 AND form_id = ?2 AND owner_id = ?3`,
  )
    .bind(id, formId, ownerId)
    .first<Record<string, any>>();
  if (!r) throw notFound("Submission not found.");
  if (r.is_read === 0) {
    await env.DB.prepare(`UPDATE submissions SET is_read = 1 WHERE id = ?1 AND owner_id = ?2`).bind(id, ownerId).run();
  }
  let fields: [string, string][] = [];
  try {
    fields = Object.entries(JSON.parse(r.fields) as Record<string, unknown>).map(([k, v]) => [k, String(v)]);
  } catch {
    /* keep empty */
  }
  return {
    id: r.id as string,
    createdAt: r.created_at as number,
    isSpam: r.is_spam === 1,
    spamReason: r.spam_reason as string | null,
    email: r.email as string | null,
    senderName: r.sender_name as string | null,
    subject: r.subject as string | null,
    siteUrl: r.site_url as string | null,
    userAgent: r.user_agent as string | null,
    country: r.country as string | null,
    ipAddress: (r.ip_address as string | null) ?? null,
    attachments: await listSubmissionAttachments(env, r.id as string, null),
    fields, // ordered [name, value] pairs; the SPA renders them as text (React escapes)
    isStarred: r.is_starred === 1,
    archivedAt: (r.archived_at as number | null) ?? null,
    leadStatus: (r.lead_status as LeadStatus | null) ?? null,
    assigneeUserId: (r.assignee_user_id as string | null) ?? null,
    followUpAt: (r.follow_up_at as string | null) ?? null,
    editedAt: (r.edited_at as number | null) ?? null,
    source: parseSourceMeta(r.source_meta as string | null),
    notes: viewer ? await listNotes(env, ownerId, r.id as string, viewer) : [],
  };
}

/** Move submissions between Inbox and Spam. Counters on the form follow the move. */
export async function markSpam(env: Env, ownerId: string, formId: string, ids: string[], spam: boolean) {
  await assertFormOwner(env, ownerId, formId);
  const list = ids.slice(0, 100);
  if (list.length === 0) return { changed: 0 };
  // One batch (one transaction): the move and the recount can never drift apart.
  const [changed] = await env.DB.batch([
    env.DB.prepare(
      // Moving between Inbox and Spam also moves the row onto that folder's retention (spam is shorter).
      `UPDATE submissions SET is_spam = ?4, spam_reason = CASE WHEN ?4 = 1 THEN 'manual' ELSE NULL END,
              expires_at = ${expiresAtForForm("submissions.form_id", "submissions.created_at", "?4")}
        WHERE ${PICKED_SQL} AND is_spam <> ?4 RETURNING id`,
    ).bind(formId, ownerId, JSON.stringify(list), spam ? 1 : 0),
    recountForm(env, formId, ownerId),
  ]);
  const n = changed.results.length;
  return { changed: n };
}

export async function deleteSubmissions(env: Env, ownerId: string, formId: string, ids: string[]) {
  await assertFormOwner(env, ownerId, formId);
  const list = ids.slice(0, 100);
  if (list.length === 0) return { deleted: 0 };
  const picked = JSON.stringify(list);
  const owned = `(SELECT id FROM submissions WHERE ${PICKED_SQL})`;
  const [, , , , , res] = await env.DB.batch([
    // Send records go with their submission (same scope: only rows this owner's form really holds).
    env.DB.prepare(
      `DELETE FROM notification_sends WHERE submission_id IN ${owned}`,
    ).bind(formId, ownerId, picked),
    // Autoresponder log rows inside the 24 h cap window stay (HMAC of the address only; the cron drops them after
    // 7 days): deleting a submission must not reset the per-address and per-form caps (T03, security review).
    env.DB.prepare(
      `DELETE FROM autoresponder_sends WHERE created_at <= ?4 AND submission_id IN ${owned}`,
    ).bind(formId, ownerId, picked, Date.now() - 86_400_000),
    env.DB.prepare(
      `DELETE FROM deliveries WHERE submission_id IN ${owned}`,
    ).bind(formId, ownerId, picked),
    // W1-C: notes go with their submission.
    env.DB.prepare(
      `DELETE FROM submission_notes WHERE form_id = ?1 AND submission_id IN ${owned}`,
    ).bind(formId, ownerId, picked),
    // Files: due now; the uploads cron deletes the R2 objects and rows (src/server/uploads).
    env.DB.prepare(
      `UPDATE uploads SET expires_at = 0 WHERE submission_id IN ${owned}`,
    ).bind(formId, ownerId, picked),
    env.DB.prepare(`DELETE FROM submissions WHERE ${PICKED_SQL} RETURNING id`).bind(formId, ownerId, picked),
    recountForm(env, formId, ownerId),
  ]);
  return { deleted: res.results.length };
}

/**
 * Recount a form's Inbox/Spam badges from the stored rows (uses idx_submissions_form_inbox). Self-healing:
 * a stored counter that ever went wrong is corrected by the next move or delete.
 */
function recountForm(env: Env, formId: string, ownerId: string) {
  return env.DB.prepare(
    `UPDATE forms SET submission_count = (SELECT COUNT(*) FROM submissions WHERE form_id = ?1 AND is_spam = 0),
                      spam_count = (SELECT COUNT(*) FROM submissions WHERE form_id = ?1 AND is_spam = 1)
      WHERE id = ?1 AND owner_id = ?2`,
  ).bind(formId, ownerId);
}
