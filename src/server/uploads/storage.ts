import { featureLimits, type FeatureLimits } from "../app/features";
import type { Env } from "../env";
import { r2KeyFor } from "./sign";

/**
 * R2 and D1 bookkeeping for uploads. R2 keys are always `f/<form_id>/<upload_id>` (T32): never derived from the
 * file name, which is kept only as sanitised display text in uploads.filename.
 */

/** An unattached upload is deleted by the cron this long after it was stored (or its token issued). */
export const UNATTACHED_TTL_MS = 60 * 60_000;
/** Files of an accepted submission wait longer: the queue may retry storing it for about 14 hours (consumer.ts). */
export const ACCEPTED_TTL_MS = 24 * 60 * 60_000;

const month = (ms: number) => new Date(ms).toISOString().slice(0, 7);

export type UploadLimits = FeatureLimits["uploads"];

/** The uploads limits for an owner's plan. */
export async function ownerUploadLimits(env: Env, ownerId: string): Promise<UploadLimits> {
  const row = await env.DB.prepare(`SELECT plan FROM users WHERE id = ?1`).bind(ownerId).first<{ plan: string | null }>();
  return featureLimits(row?.plan ?? "free").uploads;
}

/** Can this form store files right now? Needs the form switch, the plan and an R2 binding. */
export function uploadsUsable(env: Env, formUploadsEnabled: boolean, limits: UploadLimits): boolean {
  return formUploadsEnabled && !!env.UPLOADS && limits.enabled && limits.maxFilesPerSubmission > 0 && limits.maxBytesPerSubmission > 0;
}

/** Bytes stored this calendar month (usage.upload_bytes). */
export async function monthlyUploadBytes(env: Env, ownerId: string, now = Date.now()): Promise<number> {
  const row = await env.DB.prepare(`SELECT upload_bytes FROM usage WHERE owner_id = ?1 AND month = ?2`)
    .bind(ownerId, month(now))
    .first<{ upload_bytes: number }>();
  return row?.upload_bytes ?? 0;
}

/** Add stored bytes to this month's usage row. */
export function countUploadBytesStmt(env: Env, ownerId: string, bytes: number, now = Date.now()) {
  return env.DB.prepare(
    `INSERT INTO usage (owner_id, month, upload_bytes, updated_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(owner_id, month) DO UPDATE SET upload_bytes = upload_bytes + excluded.upload_bytes, updated_at = excluded.updated_at`,
  ).bind(ownerId, month(now), bytes, now);
}

export async function sha256HexBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Write one object. Private bucket; the content type is the sniffed one, never the visitor's claim. */
export async function putObject(env: Env, formId: string, uploadId: string, bytes: Uint8Array<ArrayBuffer>, mime: string): Promise<string> {
  const key = r2KeyFor(formId, uploadId);
  await env.UPLOADS!.put(key, bytes, { httpMetadata: { contentType: mime } });
  return key;
}
