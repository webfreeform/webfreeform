import type { AttachmentInfo } from "../app/types";
import { safeFilename } from "../app/validation";
import { isDev, type Env, type PendingSubmission } from "../env";
import { newId } from "../ids";
import { DOWNLOAD_TTL_MS, r2KeyFor, signDownload, UPLOAD_ID_RE, type DownloadPurpose } from "./sign";
import { isUnscannedMime, sniff, sniffMessage } from "./sniff";
import {
  ACCEPTED_TTL_MS,
  countUploadBytesStmt,
  monthlyUploadBytes,
  ownerUploadLimits,
  putObject,
  sha256HexBytes,
  uploadsUsable,
} from "./storage";

/**
 * File uploads on R2 (docs/plan/11-feature-parity.md, WP2).
 *
 * Lifecycle: an `uploads` row is 'pending' while its upload token is unused (GET /upload), 'uploaded' once the
 * bytes are in R2 (POST /upload/:token, or a file sent straight to /submit), and 'attached' when attachUploads()
 * links it to the stored submission (submission_id set, expires_at NULL = lives as long as the submission).
 * Pending and uploaded rows carry expires_at = one hour, so files never attached to a submission are deleted by the
 * cron. When submissions are deleted (retention, manual delete, form/account purge) src/server/retention.ts sets
 * the rows' expires_at to 0, and purgeExpiredUploads() deletes the R2 objects and then the rows.
 */

/** A file part from a multipart /submit body (src/server/parse.ts). */
export interface IncomingFile {
  fieldName: string;
  filename: string;
  type: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export type SubmissionUploads =
  | { ok: true; uploadIds: string[]; usedAttachmentField: boolean; store: () => Promise<void> }
  | { ok: false; status: 400 | 413; message: string };

/**
 * The value of the client uploader's hidden `attachment` input: one or more upl_ ids. Returns null when the value
 * is not that (an ordinary form field that happens to be called "attachment" stays a field).
 */
export function parseAttachmentIds(raw: string | undefined): string[] | null {
  if (!raw) return null;
  const parts = raw
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts.length > 20 || !parts.every((p) => UPLOAD_ID_RE.test(p))) return null;
  return [...new Set(parts)];
}

const tooMany = (n: number) => `Too many files. Send at most ${n}.`;
const tooBig = (bytes: number) => `The files are too large. Send at most ${Math.floor(bytes / (1024 * 1024))} MB in total.`;
export const MONTHLY_FULL = "This form can't take more files this month.";

/**
 * Decide what happens to the files of one /submit request, before anything is written. Files sent straight in the
 * body and files uploaded earlier with the client uploader count together against the per-submission limits.
 * When the form, the plan or the server doesn't allow uploads, files are dropped and the submission goes on
 * without them (as before uploads existed). `store()` writes the direct files to R2; call it just before enqueueing.
 */
export async function resolveSubmissionUploads(
  env: Env,
  form: { formId: string; ownerId: string; uploadsEnabled: boolean },
  files: IncomingFile[],
  attachmentIds: string[] | null,
  now = Date.now(),
): Promise<SubmissionUploads> {
  const none = { ok: true as const, uploadIds: [], usedAttachmentField: false, store: async () => {} };
  if (files.length === 0 && !attachmentIds) return none;
  if (!form.uploadsEnabled || !env.UPLOADS) return { ...none, usedAttachmentField: !!attachmentIds };
  const limits = await ownerUploadLimits(env, form.ownerId);
  if (!uploadsUsable(env, form.uploadsEnabled, limits)) return { ...none, usedAttachmentField: !!attachmentIds };

  // Files from the client uploader: only this form's, already stored and not yet used by another submission.
  let earlier: { id: string; size_bytes: number }[] = [];
  if (attachmentIds) {
    const { results } = await env.DB.prepare(
      `SELECT id, size_bytes FROM uploads
        WHERE id IN (SELECT value FROM json_each(?1)) AND form_id = ?2 AND status = 'uploaded'
          AND submission_id IS NULL AND (expires_at IS NULL OR expires_at > ?3)`,
    )
      .bind(JSON.stringify(attachmentIds), form.formId, now)
      .all<{ id: string; size_bytes: number | null }>();
    earlier = results.map((r) => ({ id: r.id, size_bytes: r.size_bytes ?? 0 }));
  }

  const count = files.length + earlier.length;
  if (count > limits.maxFilesPerSubmission) return { ok: false, status: 400, message: tooMany(limits.maxFilesPerSubmission) };
  const directBytes = files.reduce((n, f) => n + f.bytes.byteLength, 0);
  const total = directBytes + earlier.reduce((n, r) => n + r.size_bytes, 0);
  if (total > limits.maxBytesPerSubmission) return { ok: false, status: 413, message: tooBig(limits.maxBytesPerSubmission) };

  const checked: (IncomingFile & { name: string; mime: string; id: string })[] = [];
  for (const f of files) {
    const name = safeFilename(f.filename);
    const r = sniff(name, f.bytes);
    if (!r.ok) return { ok: false, status: 400, message: sniffMessage(r, name) };
    checked.push({ ...f, name, mime: r.mime, id: newId("upl", now) });
  }
  if (directBytes > 0 && (await monthlyUploadBytes(env, form.ownerId, now)) + directBytes > limits.monthlyBytes) {
    return { ok: false, status: 413, message: MONTHLY_FULL };
  }

  return {
    ok: true,
    usedAttachmentField: !!attachmentIds,
    uploadIds: [...checked.map((f) => f.id), ...earlier.map((r) => r.id)],
    store: async () => {
      const rows: D1PreparedStatement[] = [];
      // Files uploaded earlier have waited part of their hour already: give the queue a full window to attach them.
      if (earlier.length) {
        rows.push(
          env.DB.prepare(`UPDATE uploads SET expires_at = ?2 WHERE id IN (SELECT value FROM json_each(?1)) AND status = 'uploaded' AND expires_at > ?3`).bind(
            JSON.stringify(earlier.map((r) => r.id)),
            now + ACCEPTED_TTL_MS,
            now, // one that ran out is the cron's: its file may be gone already
          ),
        );
      }
      for (const f of checked) {
        rows.push(
          env.DB.prepare(
            `INSERT INTO uploads (id, form_id, owner_id, r2_key, filename, field_name, content_type, sniffed_type, sha256,
                                  size_bytes, upload_token_hash, status, created_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'direct', 'uploaded', ?11, ?12)`,
          ).bind(
            f.id, form.formId, form.ownerId, r2KeyFor(form.formId, f.id), f.name, f.fieldName.slice(0, 200) || null, (f.type || "").slice(0, 200) || null,
            f.mime, await sha256HexBytes(f.bytes), f.bytes.byteLength, now, now + ACCEPTED_TTL_MS,
          ),
        );
      }
      if (rows.length === 0) return;
      if (checked.length) rows.push(countUploadBytesStmt(env, form.ownerId, directBytes, now));
      // Rows first: an object without a row would never be found again, a row without an object is cleaned up.
      await env.DB.batch(rows);
      await Promise.all(checked.map((f) => putObject(env, form.formId, f.id, f.bytes, f.mime)));
    },
  };
}

/** Link this submission's uploads (s.uploadIds) to the stored submission. Spam keeps its files too (deleted with it). */
export async function attachUploads(env: Env, s: PendingSubmission): Promise<void> {
  const ids = (s.uploadIds ?? []).filter((id) => UPLOAD_ID_RE.test(id));
  if (ids.length === 0) return;
  await env.DB.prepare(
    `UPDATE uploads SET submission_id = ?1, status = 'attached', expires_at = NULL
      WHERE id IN (SELECT value FROM json_each(?2)) AND form_id = ?3 AND owner_id = ?4
        AND status = 'uploaded' AND submission_id IS NULL`,
  )
    .bind(s.id, JSON.stringify(ids), s.formId, s.ownerId)
    .run();
}

const PURGE_BATCH = 250;
const PURGE_ROUNDS = 4;

/** Cron: delete R2 objects, then rows, for uploads whose expires_at has passed (unattached after 1 h, or detached). Bounded. */
export async function purgeExpiredUploads(env: Env, now = Date.now()): Promise<{ deleted: number }> {
  // Without the bucket there is nothing we could delete; keep the rows so the objects are found once it is back.
  if (!env.UPLOADS) return { deleted: 0 };
  let deleted = 0;
  for (let round = 0; round < PURGE_ROUNDS; round++) {
    const { results } = await env.DB.prepare(
      `SELECT id, r2_key FROM uploads WHERE expires_at IS NOT NULL AND expires_at <= ?1 ORDER BY expires_at LIMIT ?2`,
    )
      .bind(now, PURGE_BATCH)
      .all<{ id: string; r2_key: string }>();
    if (results.length === 0) break;
    // Objects first: a crash in between only leaves rows, which the next run retries (deleting a missing key is fine).
    await deleteObjects(env, results.map((r) => r.r2_key));
    await env.DB.prepare(`DELETE FROM uploads WHERE id IN (SELECT value FROM json_each(?1)) AND expires_at <= ?2`)
      .bind(JSON.stringify(results.map((r) => r.id)), now)
      .run();
    deleted += results.length;
    if (results.length < PURGE_BATCH) break;
  }
  return { deleted };
}

/** Where download links point: the user-content host when set (D4), else the given origin (API host). */
export function filesBase(env: Env, origin: string): string {
  return env.FILES_HOST ? `https://${env.FILES_HOST}` : origin.replace(/\/+$/, "");
}

/**
 * The origin for a fresh download link made inside a request (dashboard redirect route). Production: FILES_HOST,
 * else API_HOST, never a request header. Dev with no hosts: the Worker's own origin (the dashboard's Vite server
 * on :5173 only proxies /api, so its port is swapped for the Worker's :4322, as the dashboard does for site links).
 */
export function requestFilesOrigin(env: Env, requestUrl: string): string {
  if (env.FILES_HOST) return `https://${env.FILES_HOST}`;
  if (env.API_HOST) return `https://${env.API_HOST}`;
  const u = new URL(requestUrl);
  if (isDev(env) && u.port === "5173") u.port = "4322";
  return u.origin;
}

export const appFileUrl = (formId: string, submissionId: string, uploadId: string) =>
  `/api/app/forms/${encodeURIComponent(formId)}/submissions/${encodeURIComponent(submissionId)}/files/${encodeURIComponent(uploadId)}`;

/**
 * Attachments of one submission. Caller has checked ownership.
 * - origin null (dashboard): downloadUrl is the same-origin redirect route, which signs a fresh 5-minute link.
 * - origin set (email, /v1): a signed /files/<token> link on FILES_HOST or that origin; 7 days by default.
 */
export async function listSubmissionAttachments(
  env: Env,
  submissionId: string,
  origin: string | null,
  opts: { purpose?: DownloadPurpose; ttlMs?: number; now?: number } = {},
): Promise<AttachmentInfo[]> {
  const now = opts.now ?? Date.now();
  const { results } = await env.DB.prepare(
    `SELECT id, form_id, filename, field_name, size_bytes, content_type, sniffed_type FROM uploads
      WHERE submission_id = ?1 AND status = 'attached' AND (expires_at IS NULL OR expires_at > ?2)
      ORDER BY id LIMIT 50`,
  )
    .bind(submissionId, now)
    .all<{ id: string; form_id: string; filename: string; field_name: string | null; size_bytes: number | null; content_type: string | null; sniffed_type: string | null }>();
  const purpose = opts.purpose ?? "mail";
  const out: AttachmentInfo[] = [];
  for (const r of results) {
    const mime = r.sniffed_type ?? "application/octet-stream";
    out.push({
      id: r.id,
      filename: safeFilename(r.filename),
      fieldName: r.field_name,
      size: r.size_bytes ?? 0,
      contentType: mime,
      unscanned: isUnscannedMime(mime),
      downloadUrl:
        origin === null
          ? appFileUrl(r.form_id, submissionId, r.id)
          : `${filesBase(env, origin)}/files/${await signDownload(env, r.form_id, r.id, purpose, now, opts.ttlMs ?? DOWNLOAD_TTL_MS[purpose])}`,
    });
  }
  return out;
}

/** Delete R2 objects by key (best effort, batched by 1,000). Missing bucket = nothing to delete. */
export async function deleteObjects(env: Env, keys: string[]): Promise<void> {
  if (!env.UPLOADS || keys.length === 0) return;
  for (let i = 0; i < keys.length; i += 1000) await env.UPLOADS.delete(keys.slice(i, i + 1000));
}

