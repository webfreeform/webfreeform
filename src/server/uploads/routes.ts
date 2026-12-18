import { Hono, type Context } from "hono";
import { safeFilename } from "../app/validation";
import type { Env } from "../env";
import { lookupKey, normalizeAccessKey } from "../forms";
import { keyError, MALFORMED_KEY, type KeyError } from "../deletedForms";
import { newId } from "../ids";
import { checkOrigin, hostOf } from "../origin";
import { ParseError, readCapped } from "../parse";
import { allow, clientIp, hashIp, isIpBlocked, TOO_MANY } from "../ratelimit";
import { MONTHLY_FULL } from "./index";
import { hashToken, newUploadToken, r2KeyFor, UPLOAD_TOKEN_RE, UPLOAD_TOKEN_TTL_MS, verifyDownload } from "./sign";
import { extensionAllowed, INLINE_MIME, sniff, sniffMessage } from "./sniff";
import {
  countUploadBytesStmt,
  monthlyUploadBytes,
  ownerUploadLimits,
  putObject,
  sha256HexBytes,
  UNATTACHED_TTL_MS,
  uploadsUsable,
} from "./storage";

/**
 * Public upload and download routes. OWNER: WP2. Mounted in src/worker.ts (CORS for /upload is set there).
 *   GET  /upload?file=<name>&type=<mime>&id=<access_key>[&size=<bytes>&field=<input name>] -> { url, fields, key }
 *   POST /upload/:token                                    -> store the file in R2 (bytes counted while reading)
 *   GET  /files/:token                                     -> signed download (Content-Disposition: attachment, sandbox CSP)
 */
export const uploadRoutes = new Hono<{ Bindings: Env }>();

type C = Context<{ Bindings: Env }>;

/** Upload tokens one form may have outstanding (not yet attached) per hour (04-security.md rate limits). */
export const FORM_UPLOADS_PER_HOUR = 100;
/** Room for the multipart framing and the presigned-style fields around the file part. */
const MULTIPART_OVERHEAD = 64 * 1024;

const fail = (c: C, status: 400 | 403 | 404 | 410 | 413 | 503, message: string) => c.json({ success: false, message }, status);
const keyFail = (c: C, e: KeyError) => c.json({ success: false, message: e.message, code: e.code }, e.status);
const tooMany = (c: C) => {
  c.header("Retry-After", "60");
  return c.json({ success: false, message: TOO_MANY }, 429);
};

/** GET /upload: issue a single-use upload URL for one file (Web3Forms-style response shape). */
uploadRoutes.get("/upload", async (c) => {
  const ip = clientIp(c.req.raw);
  const ipHash = ip ? await hashIp(c.env, ip) : null;
  if (ipHash) {
    if (await isIpBlocked(c.env, ipHash)) return tooMany(c);
    if (!(await allow(c.env.RL_UPLOAD_IP, ipHash))) return tooMany(c);
  }

  const q = c.req.query();
  const accessKey = normalizeAccessKey(q.id);
  if (!accessKey) return keyFail(c, MALFORMED_KEY);
  const rawName = (q.file ?? "").slice(0, 1000);
  if (!rawName.trim()) return fail(c, 400, "Missing file name.");
  const filename = safeFilename(rawName);
  if (!extensionAllowed(filename)) return fail(c, 400, sniffMessage({ ok: false, reason: "extension" }, filename));
  // Optional: the input's name, shown in the dashboard ("from resume"). Display text only.
  const fieldName = (q.field ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) || null;
  let size: number | null = null;
  if (q.size !== undefined && q.size !== "") {
    if (!/^\d{1,12}$/.test(q.size)) return fail(c, 400, "Invalid file size.");
    size = Number(q.size);
    if (size === 0) return fail(c, 400, sniffMessage({ ok: false, reason: "empty" }, filename));
  }

  const found = await lookupKey(c.env, accessKey);
  if (found.kind !== "live") return keyFail(c, keyError(found)); // the submission that follows records a deleted-form hit
  const form = found.form;
  if (form.status !== "active") return fail(c, 403, "This form is not accepting submissions right now.");
  const origin = c.req.header("origin") ?? c.req.header("referer") ?? null;
  const originCheck = checkOrigin(origin, form.allowedDomains, form.allowServerSide, hostOf(c.env.APP_ORIGIN));
  if (!originCheck.ok) return fail(c, 403, "This website is not allowed to use this form. Add it to the form's allowed domains.");

  const limits = await ownerUploadLimits(c.env, form.ownerId);
  if (!uploadsUsable(c.env, form.uploadsEnabled, limits)) return fail(c, 403, "This form doesn't accept files.");
  if (size !== null && size > limits.maxBytesPerSubmission) {
    return fail(c, 413, `The file is too large. Send at most ${Math.floor(limits.maxBytesPerSubmission / (1024 * 1024))} MB in total.`);
  }

  const now = Date.now();
  const recent = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM uploads WHERE form_id = ?1 AND created_at > ?2 AND status != 'attached'`,
  )
    .bind(form.formId, now - 3_600_000)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= FORM_UPLOADS_PER_HOUR) return tooMany(c);
  if ((await monthlyUploadBytes(c.env, form.ownerId, now)) + (size ?? 1) > limits.monthlyBytes) return fail(c, 413, MONTHLY_FULL);

  const token = newUploadToken();
  const id = newId("upl", now);
  await c.env.DB.prepare(
    `INSERT INTO uploads (id, form_id, owner_id, r2_key, filename, field_name, content_type, size_bytes, upload_token_hash, status, created_at, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pending', ?10, ?11)`,
  )
    .bind(
      id, form.formId, form.ownerId, r2KeyFor(form.formId, id), filename, fieldName, (q.type ?? "").slice(0, 200) || null, size,
      await hashToken(token), now, now + UNATTACHED_TTL_MS,
    )
    .run();

  const url = `${new URL(c.req.url).origin}/upload/${token}`;
  return c.json({ success: true, url, fields: {}, key: id, expiresAt: now + UPLOAD_TOKEN_TTL_MS });
});

/** POST /upload/:token: the file itself, as a multipart body (presigned-POST style: any fields plus `file`) or raw bytes. */
uploadRoutes.post("/upload/:token", async (c) => {
  const ip = clientIp(c.req.raw);
  const ipHash = ip ? await hashIp(c.env, ip) : null;
  if (ipHash && (await isIpBlocked(c.env, ipHash))) return tooMany(c);
  if (!c.env.UPLOADS) return fail(c, 503, "File uploads are not available on this server.");

  const token = c.req.param("token");
  if (!UPLOAD_TOKEN_RE.test(token)) return fail(c, 404, "This upload link is not valid.");
  const now = Date.now();
  const hash = await hashToken(token);
  // Single use: the first request to claim the token wins, whatever happens to its body afterwards.
  const row = await c.env.DB.prepare(
    `UPDATE uploads SET upload_token_hash = 'used:' || upload_token_hash
      WHERE upload_token_hash = ?1 AND status = 'pending' AND created_at > ?2
      RETURNING id, form_id, owner_id, filename, size_bytes`,
  )
    .bind(hash, now - UPLOAD_TOKEN_TTL_MS)
    .first<{ id: string; form_id: string; owner_id: string; filename: string; size_bytes: number | null }>();
  if (!row) return fail(c, 410, "This upload link has expired or was already used. Choose the file again.");

  const limits = await ownerUploadLimits(c.env, row.owner_id);
  const max = Math.min(row.size_bytes ?? limits.maxBytesPerSubmission, limits.maxBytesPerSubmission);
  const type = (c.req.header("content-type") ?? "").toLowerCase();
  const multipart = type.includes("multipart/form-data");

  let bytes: Uint8Array<ArrayBuffer>;
  try {
    const body = await readCapped(c.req.raw, multipart ? max + MULTIPART_OVERHEAD : max);
    if (multipart) {
      const form = await new Response(body, { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData();
      const named = form.get("file");
      const file = named && typeof named !== "string" ? named : [...form.values()].find((v): v is File => typeof v !== "string");
      if (!file) return fail(c, 400, "No file in the request. Send it in a field called file.");
      bytes = new Uint8Array(await file.arrayBuffer());
    } else {
      bytes = body;
    }
  } catch (e) {
    if (e instanceof ParseError) return fail(c, e.status === 413 ? 413 : 400, e.status === 413 ? "The file is larger than declared or over the limit." : e.message);
    return fail(c, 400, "Invalid upload body.");
  }
  if (bytes.byteLength > max) return fail(c, 413, "The file is larger than declared or over the limit.");

  const checked = sniff(row.filename, bytes);
  if (!checked.ok) return fail(c, 400, sniffMessage(checked, row.filename));
  if ((await monthlyUploadBytes(c.env, row.owner_id, now)) + bytes.byteLength > limits.monthlyBytes) return fail(c, 413, MONTHLY_FULL);

  await putObject(c.env, row.form_id, row.id, bytes, checked.mime);
  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE uploads SET status = 'uploaded', size_bytes = ?2, sniffed_type = ?3, sha256 = ?4, expires_at = ?5 WHERE id = ?1`,
    ).bind(row.id, bytes.byteLength, checked.mime, await sha256HexBytes(bytes), now + UNATTACHED_TTL_MS),
    countUploadBytesStmt(c.env, row.owner_id, bytes.byteLength, now),
  ]);
  return c.json({ success: true, key: row.id, size: bytes.byteLength });
});

/** RFC 6266 / 5987 Content-Disposition with an ASCII fallback. The name is already sanitised (safeFilename). */
export function contentDisposition(kind: "attachment" | "inline", filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** Headers every file response carries, errors included (R-WEB-5, T31). */
function fileHeaders(extra: Record<string, string> = {}): Headers {
  return new Headers({
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
    "Cross-Origin-Resource-Policy": "same-site",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex",
    ...extra,
  });
}

const textResponse = (status: number, message: string) =>
  new Response(message, { status, headers: fileHeaders({ "Content-Type": "text/plain; charset=utf-8" }) });

/** Files are served only from the download host: FILES_HOST when set (D4), else the API host. Dev: any host. */
function onFilesHost(env: Env, host: string): boolean {
  const want = env.FILES_HOST || env.API_HOST;
  return !want || host.toLowerCase() === want.toLowerCase();
}

/** GET /files/:token: a signed, expiring download. Never inline except a matching image allowlist. */
uploadRoutes.get("/files/:token", async (c) => {
  if (!onFilesHost(c.env, new URL(c.req.url).hostname)) return textResponse(404, "Not found.");
  if (!c.env.UPLOADS) return textResponse(404, "Not found.");
  const now = Date.now();
  const t = await verifyDownload(c.env, c.req.param("token"), now);
  if (!t) return textResponse(404, "This download link has expired or is not valid. Open the submission in your dashboard to get a new one.");

  const row = await c.env.DB.prepare(
    `SELECT u.filename, u.sniffed_type, u.r2_key FROM uploads u JOIN forms f ON f.id = u.form_id
      WHERE u.id = ?1 AND u.form_id = ?2 AND u.status = 'attached' AND (u.expires_at IS NULL OR u.expires_at > ?3)
        AND f.deleted_at IS NULL`,
  )
    .bind(t.uploadId, t.formId, now)
    .first<{ filename: string; sniffed_type: string | null; r2_key: string }>();
  if (!row || row.r2_key !== r2KeyFor(t.formId, t.uploadId)) return textResponse(404, "This file was deleted.");

  const obj = await c.env.UPLOADS.get(row.r2_key);
  if (!obj) return textResponse(404, "This file was deleted.");

  const name = safeFilename(row.filename);
  // Inline only for the image allowlist, and only when the stored bytes were sniffed as that image.
  const inline = !!row.sniffed_type && INLINE_MIME.has(row.sniffed_type);
  const headers = fileHeaders({
    "Content-Type": inline ? row.sniffed_type! : "application/octet-stream",
    "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", name),
    "Content-Length": String(obj.size),
  });
  return new Response(c.req.method === "HEAD" ? null : obj.body, { status: 200, headers });
});
