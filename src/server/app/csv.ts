import type { Env } from "../env";
import { AppError } from "./errors";
import { featureLimits } from "./features";
import { assertFormOwner } from "./forms";
import { PICKED_SQL } from "./inbox";

const MAX_ROWS = 10_000;
const CHUNK = 500;

/** Formula-injection guard (T22): prefix risky leading characters with ', then quote per RFC 4180. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r＝＋－＠]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export interface CsvOptions {
  /** Field names to include, in this order (default: every field seen). Metadata columns are always included. */
  fields?: string[];
  /** Only these submission ids (default: all). */
  ids?: string[];
}

export const CSV_LIMIT_MESSAGE = "You've exported a lot this hour. Try again in a little while.";

/**
 * Exports per account per clock hour (features.submissions.csvExportsPerHour), counted in KV. KV is eventually
 * consistent, so a burst from several places at once can overshoot slightly; this is a fair-use cap, not a
 * security boundary. Throws 429 when the hour's allowance is used up.
 */
export async function takeCsvExport(env: Pick<Env, "DB" | "CACHE">, ownerId: string, now = Date.now()) {
  const row = await env.DB.prepare(`SELECT plan FROM users WHERE id = ?1`).bind(ownerId).first<{ plan: string | null }>();
  const limit = featureLimits(row?.plan).submissions.csvExportsPerHour;
  const key = `csv:h:${ownerId}:${Math.floor(now / 3_600_000)}`;
  const used = Number((await env.CACHE.get(key)) ?? 0) || 0;
  if (used >= limit) throw new AppError(429, CSV_LIMIT_MESSAGE);
  await env.CACHE.put(key, String(used + 1), { expirationTtl: 3700 });
}

type Raw = {
  id: string;
  created_at: number;
  email: string | null;
  subject: string | null;
  spam_reason: string | null;
  fields: string;
  is_starred: number;
  archived_at: number | null;
  lead_status: string | null;
  source_meta: string | null;
};
type ExportRow = Omit<Raw, "fields"> & { fields: Record<string, unknown> };

/**
 * The rows of one export (CSV or JSON): newest first, capped at 10,000, or only the chosen ids. Counts toward the
 * hourly export cap, which CSV and JSON share.
 */
async function loadExportRows(env: Env, ownerId: string, formId: string, spam: boolean, opts: CsvOptions) {
  const only = opts.ids?.length ? new Set(opts.ids) : null;
  const form = await assertFormOwner(env, ownerId, formId);
  await takeCsvExport(env, ownerId);
  const rows: ExportRow[] = [];
  const push = (r: Raw) => {
    let fields: Record<string, unknown> = {};
    try {
      fields = JSON.parse(r.fields);
    } catch {
      /* keep empty */
    }
    rows.push({ ...r, fields });
  };
  const cols = `SELECT id, created_at, email, subject, spam_reason, fields, is_starred, archived_at, lead_status, source_meta FROM submissions`;
  if (only) {
    // Selected rows, newest first.
    const ids = [...only].filter((id) => /^sub_[0-9A-Z]{26}$/.test(id)).slice(0, 1000);
    const { results } = await env.DB.prepare(`${cols} WHERE ${PICKED_SQL} AND is_spam = ?4 ORDER BY id DESC`)
      .bind(formId, ownerId, JSON.stringify(ids), spam ? 1 : 0)
      .all<Raw>();
    results.forEach(push);
  } else {
    let cursor = "sub_~";
    while (rows.length < MAX_ROWS) {
      const { results } = await env.DB.prepare(`${cols} WHERE form_id = ?1 AND +owner_id = ?2 AND is_spam = ?3 AND id < ?4 ORDER BY id DESC LIMIT ?5`)
        .bind(formId, ownerId, spam ? 1 : 0, cursor, Math.min(CHUNK, MAX_ROWS - rows.length))
        .all<Raw>();
      results.forEach(push);
      if (results.length < CHUNK) break;
      cursor = results[results.length - 1]!.id;
    }
  }
  return { form, rows };
}

const exportName = (formName: string, spam: boolean, ext: "csv" | "json") => {
  const safeName = formName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "form";
  return `submissions-${safeName}-${new Date().toISOString().slice(0, 10)}${spam ? "-spam" : ""}.${ext}`;
};

/** Build a CSV of a form's submissions (newest first, capped at 10,000 rows). Counts toward the hourly export cap. */
export async function exportCsv(env: Env, ownerId: string, formId: string, spam: boolean, opts: CsvOptions = {}) {
  const { form, rows } = await loadExportRows(env, ownerId, formId, spam, opts);
  let fieldNames: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r.fields)) if (!seen.has(k)) (seen.add(k), fieldNames.push(k));
  if (opts.fields?.length) fieldNames = [...new Set(opts.fields)].slice(0, 100);

  const header = ["submission_id", "submitted_at", "reply_to_email", "email_subject", ...(spam ? ["spam_reason"] : []), ...fieldNames];
  const lines = [header.map(csvCell).join(",")];
  for (const r of rows) {
    lines.push(
      [r.id, new Date(r.created_at).toISOString(), r.email, r.subject, ...(spam ? [r.spam_reason] : []), ...fieldNames.map((k) => r.fields[k])]
        .map(csvCell)
        .join(","),
    );
  }
  return { body: "﻿" + lines.join("\r\n") + "\r\n", filename: exportName(form.name, spam, "csv") };
}

/** Largest JSON export body; rows past it are left out and the file says so (truncated: true). */
export const JSON_MAX_BYTES = 20 * 1024 * 1024;

/**
 * JSON export (W1-C): same rows, field choice, cap and hourly limit as the CSV. Values exactly as stored (no
 * formula guard: JSON is not opened by spreadsheets), plus the inbox state and the source of each submission.
 */
export async function exportJson(env: Env, ownerId: string, formId: string, spam: boolean, opts: CsvOptions = {}) {
  const { form, rows } = await loadExportRows(env, ownerId, formId, spam, opts);
  const pick = opts.fields?.length ? [...new Set(opts.fields)].slice(0, 100) : null;
  const items: string[] = [];
  let bytes = 0;
  let truncated = false;
  for (const r of rows) {
    let fields: Record<string, unknown> = r.fields;
    if (pick) {
      fields = {};
      for (const k of pick) if (Object.hasOwn(r.fields, k)) fields[k] = r.fields[k];
    }
    let source: unknown = null;
    try {
      source = r.source_meta ? JSON.parse(r.source_meta) : null;
    } catch {
      /* keep null */
    }
    const item = JSON.stringify({
      id: r.id,
      submitted_at: new Date(r.created_at).toISOString(),
      email: r.email,
      subject: r.subject,
      ...(spam ? { spam_reason: r.spam_reason } : {}),
      starred: r.is_starred === 1,
      archived: r.archived_at !== null,
      lead_status: r.lead_status,
      source,
      fields,
    });
    bytes += item.length + 2;
    if (bytes > JSON_MAX_BYTES) {
      truncated = true;
      break;
    }
    items.push(item);
  }
  const head = JSON.stringify({ form: { id: form.id, name: form.name }, folder: spam ? "spam" : "inbox", exported_at: new Date().toISOString(), count: items.length, truncated });
  const body = `${head.slice(0, -1)},"submissions":[\n${items.join(",\n")}\n]}\n`;
  return { body, filename: exportName(form.name, spam, "json") };
}
