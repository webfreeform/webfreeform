import type { AttachmentInfo, DeliveryRecord, DeliveryStatus, IntegrationSummary, IntegrationType } from "../app/types";
import { decryptSecret, encryptSecret } from "../crypto";
import type { Env } from "../env";
import { FORM_SENDS_SQL } from "../forms";

/**
 * D1 access for integrations and the delivery log. Secrets (URLs with tokens, signing secrets, chat ids, refresh
 * tokens) live encrypted in integrations.config_enc; integrations.config_public holds display data only, so the
 * dashboard never needs to decrypt anything.
 */

export interface WebhookConfig {
  url: string;
  secret: string;
}
export interface SlackConfig {
  url: string;
}
export interface DiscordConfig {
  url: string;
}
export interface TelegramConfig {
  chatId: string;
}
export interface SheetsConfig {
  refreshToken: string;
  spreadsheetId: string | null;
  sheetName: string | null;
  /** Row format (sheets.ts SheetsFormat). Missing on older connections: the defaults apply. */
  layout?: "columns" | "summary";
  timestamp?: boolean;
  submissionId?: boolean;
  formName?: boolean;
}

export type IntegrationConfig = WebhookConfig | SlackConfig | DiscordConfig | TelegramConfig | SheetsConfig;

export interface IntegrationRow {
  id: string;
  form_id: string;
  type: IntegrationType;
  name: string | null;
  enabled: number;
  config_enc: string;
  config_public: string;
  failure_count: number;
  disabled_reason: string | null;
  last_failure_at: number | null;
  created_at: number;
  updated_at: number;
}

/** Everything a sender needs to describe one submission. */
export interface DeliveryPayload {
  formId: string;
  formName: string;
  submissionId: string;
  submittedAt: number;
  fields: Record<string, string>;
  attachments: AttachmentInfo[];
  test?: boolean;
}

/**
 * Outcome of one send. `permanent` failures are not retried (the target is gone); `disable` also switches the
 * integration off and emails the owner (revoked Google access, bot removed from the chat).
 */
export interface SendOutcome {
  ok: boolean;
  status: number | null;
  error: string | null;
  durationMs: number;
  permanent?: boolean;
  disable?: string;
  retryAfter?: number | null;
}

/** Display keys that start with "_" are internal (lookups) and never sent to the browser. */
export function parsePublic(row: Pick<IntegrationRow, "config_public">): Record<string, string> {
  try {
    const v = JSON.parse(row.config_public) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v ?? {})) if (typeof val === "string") out[k] = val;
    return out;
  } catch {
    return {};
  }
}

export function toSummary(row: IntegrationRow): IntegrationSummary {
  const pub = parsePublic(row);
  const display = Object.fromEntries(Object.entries(pub).filter(([k]) => !k.startsWith("_")));
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    enabled: row.enabled === 1,
    display,
    signingSecretSet: row.type === "webhook",
    failureCount: row.failure_count,
    disabledReason: row.disabled_reason,
    lastFailureAt: row.last_failure_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function sealConfig(env: Env, config: IntegrationConfig): Promise<string> {
  return encryptSecret(env, JSON.stringify(config));
}

export async function openConfig<T extends IntegrationConfig>(env: Env, row: Pick<IntegrationRow, "config_enc">): Promise<T> {
  return JSON.parse(await decryptSecret(env, row.config_enc)) as T;
}

const COLS = `id, form_id, type, name, enabled, config_enc, config_public, failure_count, disabled_reason, last_failure_at, created_at, updated_at`;

export async function getIntegration(env: Env, id: string, formId?: string): Promise<IntegrationRow | null> {
  const sql = formId
    ? `SELECT ${COLS} FROM integrations WHERE id = ?1 AND form_id = ?2`
    : `SELECT ${COLS} FROM integrations WHERE id = ?1`;
  const stmt = env.DB.prepare(sql);
  return (formId ? stmt.bind(id, formId) : stmt.bind(id)).first<IntegrationRow>();
}

export async function listIntegrations(env: Env, formId: string): Promise<IntegrationRow[]> {
  const { results } = await env.DB.prepare(`SELECT ${COLS} FROM integrations WHERE form_id = ?1 ORDER BY created_at, id`).bind(formId).all<IntegrationRow>();
  return results;
}

export interface DeliveryRow {
  id: string;
  form_id: string;
  submission_id: string | null;
  integration_id: string | null;
  channel: string;
  target: string | null;
  status: DeliveryStatus;
  attempts: number;
  response_code: number | null;
  error: string | null;
  duration_ms: number | null;
  next_retry_at: number | null;
  created_at: number;
  updated_at: number;
}

export const DELIVERY_COLS = `id, form_id, submission_id, integration_id, channel, target, status, attempts, response_code, error, duration_ms, next_retry_at, created_at, updated_at`;

export function toDeliveryRecord(r: DeliveryRow): DeliveryRecord {
  return {
    id: r.id,
    integrationId: r.integration_id,
    submissionId: r.submission_id,
    channel: r.channel,
    target: r.target,
    status: r.status,
    attempts: r.attempts,
    responseCode: r.response_code,
    error: r.error,
    durationMs: r.duration_ms,
    nextRetryAt: r.next_retry_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Host shown in the delivery log: never a full URL (Slack, Discord and webhook URLs can carry secrets). */
export function targetHost(type: IntegrationType, pub: Record<string, string>): string {
  switch (type) {
    case "webhook":
      return pub.host ?? "webhook";
    case "slack":
      return "hooks.slack.com";
    case "discord":
      return "discord.com";
    case "telegram":
      return "api.telegram.org";
    case "google_sheets":
      return "sheets.googleapis.com";
  }
}

/** The owner's plan and account email for a form that may still send (FORM_SENDS_SQL); null when it may not. */
export async function formOwner(env: Env, formId: string) {
  return env.DB.prepare(
    `SELECT f.id AS form_id, f.name AS form_name, f.owner_id, u.email, COALESCE(u.plan, 'free') AS plan
       FROM forms f JOIN users u ON u.id = f.owner_id WHERE f.id = ?1 AND ${FORM_SENDS_SQL}`,
  )
    .bind(formId)
    .first<{ form_id: string; form_name: string; owner_id: string; email: string | null; plan: string }>();
}

/** Random bytes as base64url (no padding). */
export function randomToken(bytes = 32): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Constant-time string comparison (Workers' crypto.subtle.timingSafeEqual when present, else a manual loop). */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean };
  if (x.byteLength !== y.byteLength) {
    // Still spend comparable time, then fail.
    let acc = 1;
    for (let i = 0; i < x.byteLength; i++) acc |= x[i]! ^ (y[i % Math.max(1, y.byteLength)] ?? 0);
    return acc === 0 && false;
  }
  if (typeof subtle.timingSafeEqual === "function") return subtle.timingSafeEqual(x, y);
  let diff = 0;
  for (let i = 0; i < x.byteLength; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}
