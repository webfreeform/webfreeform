import type { ApiKeyAuth } from "../apikeys";
import type { Env } from "../env";
import type { LeadStatus, V1Form, V1Submission } from "../app/types";
import { idAt } from "../ids";
import { likePattern } from "../app/submissions";
import { parseSourceMeta } from "../source";
import { listSubmissionAttachments } from "../uploads";
import { notFoundError, v1Error } from "./http";

/**
 * Read side of /v1. Every query is scoped to the key's workspace (k.ownerId) and joins through forms.owner_id
 * (T55); a key limited to some forms only ever sees those. Foreign or unknown ids are 404, never 403.
 */

export const FORM_ID_RE = /^frm_[0-9A-Z]{26}$/;
export const SUBMISSION_ID_RE = /^sub_[0-9A-Z]{26}$/;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 100;

const iso = (ms: number) => new Date(ms).toISOString();
const formFilter = (k: ApiKeyAuth) => (k.formIds === null ? null : JSON.stringify(k.formIds));

export async function v1ListForms(env: Env, k: ApiKeyAuth): Promise<V1Form[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, name, created_at, submission_count FROM forms
      WHERE owner_id = ?1 AND deleted_at IS NULL AND (?2 IS NULL OR id IN (SELECT value FROM json_each(?2)))
      ORDER BY created_at DESC, id DESC LIMIT 500`,
  )
    .bind(k.ownerId, formFilter(k))
    .all<{ id: string; name: string; created_at: number; submission_count: number }>();
  return results.map((r) => ({ form_id: r.id, form_name: r.name, created_at: iso(r.created_at), total_count: r.submission_count }));
}

/** The form if it belongs to the key's workspace, is not deleted and the key may use it. */
export async function v1Form(env: Env, k: ApiKeyAuth, formId: string) {
  if (!FORM_ID_RE.test(formId) || (k.formIds !== null && !k.formIds.includes(formId))) throw notFoundError("Form not found.");
  const row = await env.DB.prepare(`SELECT id, access_key, status FROM forms WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NULL`)
    .bind(formId, k.ownerId)
    .first<{ id: string; access_key: string; status: string }>();
  if (!row) throw notFoundError("Form not found.");
  return row;
}

interface SubRow {
  id: string;
  form_id: string;
  created_at: number;
  ip_address: string | null;
  user_agent: string | null;
  site_url: string | null;
  fields: string;
  is_spam: number;
  is_starred: number;
  archived_at: number | null;
  lead_status: string | null;
  source_meta: string | null;
}

const SUB_COLS = `s.id, s.form_id, s.created_at, s.ip_address, s.user_agent, s.site_url, s.fields, s.is_spam,
  s.is_starred, s.archived_at, s.lead_status, s.source_meta`;

function parseFields(json: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const f = JSON.parse(json) as Record<string, unknown>;
    if (f && typeof f === "object" && !Array.isArray(f)) for (const [k, v] of Object.entries(f)) out[k] = String(v ?? "");
  } catch {
    /* keep empty */
  }
  return out;
}

async function toV1(env: Env, r: SubRow, origin: string, withFiles: boolean): Promise<V1Submission> {
  const files = withFiles ? await listSubmissionAttachments(env, r.id, origin, { purpose: "api" }) : [];
  return {
    id: r.id,
    form_id: r.form_id,
    submitted_at: iso(r.created_at),
    // Stored only when the form had "show visitor IP" on at the time (D9); otherwise null.
    ip_address: r.ip_address ?? null,
    user_agent: r.user_agent ?? null,
    site_url: r.site_url ?? null,
    fields: parseFields(r.fields),
    attachments: files.map((a) => ({ id: a.id, filename: a.filename, size: a.size, content_type: a.contentType, url: a.downloadUrl })),
    // W1-C inbox state and first-touch source (additive).
    starred: r.is_starred === 1,
    archived: r.archived_at !== null && r.archived_at !== undefined,
    lead_status: (r.lead_status as LeadStatus | null) ?? null,
    source: parseSourceMeta(r.source_meta),
  };
}

/** Which of these submissions have stored files, in one query, so a page of 100 does not cost 100 lookups. */
async function idsWithFiles(env: Env, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT submission_id AS id FROM uploads WHERE submission_id IN (SELECT value FROM json_each(?1))`,
  )
    .bind(JSON.stringify(ids))
    .all<{ id: string }>();
  return new Set(results.map((r) => r.id));
}

export interface ListQuery {
  formId?: string;
  limit?: string;
  cursor?: string;
  /** MCP only so far: also return spam (each item then carries is_spam). */
  includeSpam?: boolean;
  /** Epoch ms bounds on the submission time, inclusive. */
  since?: number;
  until?: number;
  /** Substring search over fields, email and subject. Needs formId; scans a bounded window like the dashboard. */
  q?: string;
}

/** Rows scanned per search page, the same bound as the dashboard search (07-database-review.md). */
export const SEARCH_WINDOW = 2000;

export type V1ListedSubmission = V1Submission & { is_spam?: boolean };

/**
 * Inbox submissions (not spam, not expired), newest first. Cursor = the last id of the previous page.
 * With q, each page scans at most SEARCH_WINDOW rows of the form; when that window holds no more matches but older
 * rows remain, next_cursor points past the window so the caller can keep searching older submissions.
 */
export async function v1ListSubmissions(env: Env, k: ApiKeyAuth, q: ListQuery, origin: string, now = Date.now()) {
  let limit = DEFAULT_LIMIT;
  if (q.limit !== undefined) {
    limit = Number(q.limit);
    if (!/^\d{1,3}$/.test(q.limit) || limit < 1 || limit > MAX_LIMIT) throw v1Error(400, "bad_request", `limit must be a whole number from 1 to ${MAX_LIMIT}.`);
  }
  if (q.cursor !== undefined && !SUBMISSION_ID_RE.test(q.cursor)) throw v1Error(400, "bad_request", "cursor is not valid. Use next_cursor from the previous page.");
  if (q.formId !== undefined) await v1Form(env, k, q.formId);
  let pattern: string | null = null;
  if (q.q !== undefined && q.q.trim() !== "") {
    if (q.formId === undefined) throw v1Error(400, "bad_request", "Searching needs a form_id.");
    try {
      pattern = likePattern(q.q);
    } catch {
      throw v1Error(400, "bad_request", "Search for at most 40 characters.");
    }
  }

  // Written out per case (no "?3 IS NULL OR ..."), so each folder is one index range that stops at the limit instead of
  // a read of the whole account. "+" keeps the other column a plain check for the same reason.
  const params: unknown[] = [];
  const p = (v: unknown) => `?${params.push(v)}`;
  const owner = p(k.ownerId);
  const scope = q.formId ? `s.form_id = ${p(q.formId)} AND +s.owner_id = ${owner}` : `s.owner_id = ${owner}`;
  // Submission ids are time-ordered, so the time bounds are id bounds.
  const upper = [q.cursor ?? "sub_~", ...(q.until !== undefined ? [idAt("sub", q.until + 1)] : [])].sort()[0]!;
  const range = `s.id < ${p(upper)}${q.since !== undefined ? ` AND s.id >= ${p(idAt("sub", q.since))}` : ""}`;
  const keyForms = formFilter(k);
  const checks = `+f.owner_id = ${owner} AND f.deleted_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ${p(now)})${
    keyForms ? ` AND +s.form_id IN (SELECT value FROM json_each(${p(keyForms)}))` : ""
  }`;
  const max = p(limit + 1);
  /** The newest `n` rows of each folder asked for, then the newest `n` of those. */
  const newest = (cols: string, from: string, where: string, n: string) => {
    const folder = (spam: 0 | 1) => `SELECT * FROM (SELECT ${cols} FROM ${from} WHERE ${scope} AND s.is_spam = ${spam} AND ${range}${where} ORDER BY s.id DESC LIMIT ${n})`;
    return q.includeSpam ? `SELECT * FROM (${folder(0)} UNION ALL ${folder(1)}) ORDER BY id DESC LIMIT ${n}` : folder(0);
  };
  const joined = "submissions s JOIN forms f ON f.id = s.form_id";

  let results: SubRow[];
  let nextCursor: string | null = null;
  let hasMore = false;
  if (!pattern) {
    results = (await env.DB.prepare(newest(SUB_COLS, joined, ` AND ${checks}`, max)).bind(...params).all<SubRow>()).results;
  } else {
    const window = newest("s.seq, s.id", "submissions s", "", p(SEARCH_WINDOW));
    const like = p(pattern);
    const [found, win] = await env.DB.batch<Record<string, unknown>>([
      env.DB.prepare(
        `SELECT ${SUB_COLS} FROM ${joined}
          WHERE s.seq IN (SELECT seq FROM (${window})) AND ${checks}
            AND (s.fields LIKE ${like} ESCAPE '\\' OR s.email LIKE ${like} ESCAPE '\\' OR s.subject LIKE ${like} ESCAPE '\\')
          ORDER BY s.id DESC LIMIT ${max}`,
      ).bind(...params),
      // The same bound values as above, so this names the last one too (D1 refuses values a query doesn't use).
      env.DB.prepare(`SELECT min(id) AS min_id, count(*) AS n FROM (${window}) WHERE ${like} IS NOT NULL`).bind(...params),
    ]);
    results = found!.results as unknown as SubRow[];
    const w = win!.results[0] as { min_id: string | null; n: number } | undefined;
    if (results.length <= limit && w && w.n >= SEARCH_WINDOW && w.min_id) {
      hasMore = true;
      nextCursor = w.min_id; // no more matches in this window, but older rows remain
    }
  }
  const rows = results.slice(0, limit);
  if (results.length > limit) {
    hasMore = true;
    nextCursor = rows.at(-1)?.id ?? null;
  }
  const withFiles = await idsWithFiles(env, rows.map((r) => r.id));
  const data: V1ListedSubmission[] = await Promise.all(
    rows.map(async (r) => {
      const item: V1ListedSubmission = await toV1(env, r, origin, withFiles.has(r.id));
      if (q.includeSpam) item.is_spam = r.is_spam === 1;
      return item;
    }),
  );
  return { data, has_more: hasMore, next_cursor: nextCursor };
}

/** One submission by id, inbox or spam, if the key may see its form. */
export async function v1GetSubmission(env: Env, k: ApiKeyAuth, id: string, origin: string, now = Date.now()): Promise<V1Submission> {
  if (!SUBMISSION_ID_RE.test(id)) throw notFoundError("Submission not found.");
  const r = await env.DB.prepare(
    `SELECT ${SUB_COLS} FROM submissions s JOIN forms f ON f.id = s.form_id
      WHERE s.id = ?1 AND s.owner_id = ?2 AND f.owner_id = ?2 AND f.deleted_at IS NULL
        AND (s.expires_at IS NULL OR s.expires_at > ?3)`,
  )
    .bind(id, k.ownerId, now)
    .first<SubRow>();
  if (!r || (k.formIds !== null && !k.formIds.includes(r.form_id))) throw notFoundError("Submission not found.");
  return toV1(env, r, origin, true);
}
