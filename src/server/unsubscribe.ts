import type { Context } from "hono";
import { decryptSecret, encryptSecret, hmacHex } from "./crypto";
import type { Env } from "./env";
import { escHtml, htmlResponse, simplePage } from "./htmlPage";

/**
 * One-click unsubscribe (RFC 8058, R-MAIL-6). Every notification carries a per-recipient link
 * `/u/<addressId>.<sig>` where sig = HMAC-SHA256(SECRET_KEY, "unsub:v1:<addressId>") truncated to 128 bits.
 * Stateless: nothing is stored, it never expires (unsubscribe must always work), and it is scoped to one
 * owner's linked email (recipient_addresses row). Rotating SECRET_KEY or bumping v1 revokes every link.
 *
 * GET shows a confirmation page with a button (link scanners only GET, so they never unsubscribe anyone).
 * POST unsubscribes at once with no login: that is what mail clients send for List-Unsubscribe-Post.
 * Effect: recipient_addresses.unsubscribed_at is set, deliverableRecipients() stops returning the address for
 * every form of that owner, and the dashboard shows it as "Unsubscribed". The owner re-subscribes it by sending
 * a new confirmation from Account > Emails (confirmRecipient clears unsubscribed_at).
 */

const TOKEN_VERSION = "unsub:v1:";
const SIG_HEX = 32;
const TOKEN_RE = /^(adr_[0-9A-Za-z]{1,40})\.([0-9a-f]{32})$/;

export async function unsubscribeToken(env: Env, addressId: string): Promise<string> {
  const sig = (await hmacHex(env, TOKEN_VERSION + addressId)).slice(0, SIG_HEX);
  return `${addressId}.${sig}`;
}

/** The address id a token was issued for, or null if the token is malformed or forged. */
export async function verifyUnsubscribeToken(env: Env, token: unknown): Promise<string | null> {
  if (typeof token !== "string") return null;
  const m = TOKEN_RE.exec(token);
  if (!m) return null;
  const [, addressId, sig] = m;
  const expected = (await hmacHex(env, TOKEN_VERSION + addressId!)).slice(0, SIG_HEX);
  let diff = 0;
  for (let i = 0; i < SIG_HEX; i++) diff |= expected.charCodeAt(i) ^ sig!.charCodeAt(i);
  return diff === 0 ? addressId! : null;
}

// ------------------------------------------------------------------------------------------------ autoresponder block link

/**
 * "Not you? Block these emails" link in every autoresponse: `/ar/<token>` (WP1, T03). The token seals
 * "ar:v1|<formId>|<address>" with AES-256-GCM under SECRET_KEY (src/server/crypto.ts): the GCM tag makes it
 * tamper-proof like an HMAC, and the address never shows in clear in a URL or a request log. No expiry (blocking
 * must always work); rotating SECRET_KEY or bumping v1 revokes every link.
 */
const AR_PREFIX = "ar:v1|";
const AR_TOKEN_RE = /^[A-Za-z0-9_-]{40,700}$/;

export async function autoresponderBlockToken(env: Env, formId: string, email: string): Promise<string> {
  return encryptSecret(env, `${AR_PREFIX}${formId}|${email.trim().toLowerCase()}`);
}

/** { formId, email } for a valid token, or null if malformed, forged or from another key. */
export async function verifyAutoresponderBlockToken(env: Env, token: unknown): Promise<{ formId: string; email: string } | null> {
  if (typeof token !== "string" || !AR_TOKEN_RE.test(token)) return null;
  let plain: string;
  try {
    plain = await decryptSecret(env, token);
  } catch {
    return null;
  }
  if (!plain.startsWith(AR_PREFIX)) return null;
  const rest = plain.slice(AR_PREFIX.length);
  const bar = rest.indexOf("|");
  if (bar < 1) return null;
  const formId = rest.slice(0, bar);
  const email = rest.slice(bar + 1);
  if (!/^frm_[0-9A-Za-z]{1,40}$/.test(formId) || !email.includes("@") || email.length > 254) return null;
  return { formId, email };
}

export async function autoresponderBlockUrl(env: Env, origin: string, formId: string, email: string): Promise<string> {
  return `${origin}/ar/${await autoresponderBlockToken(env, formId, email)}`;
}

/**
 * Origin for links in notification emails. Production: the public API host (never a request Host header).
 * Dev (no hosts configured): the origin the submission was posted to, carried on the queue job.
 */
export function emailLinkOrigin(env: Env, fallback?: string | null): string | null {
  if (env.API_HOST) return `https://${env.API_HOST}`;
  if (env.SITE_ORIGIN) return new URL(env.SITE_ORIGIN).origin;
  if (env.SITE_HOST) return `https://${env.SITE_HOST}`;
  return fallback ?? null;
}

/** True when emailLinkOrigin() would not need a request-derived fallback. */
export const hasConfiguredLinkOrigin = (env: Env) => Boolean(env.API_HOST || env.SITE_ORIGIN || env.SITE_HOST);

export async function unsubscribeUrl(env: Env, origin: string, addressId: string): Promise<string> {
  return `${origin}/u/${await unsubscribeToken(env, addressId)}`;
}

/** RFC 8058 headers for one recipient. */
export function listUnsubscribeHeaders(url: string): Record<string, string> {
  return { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
}

/** Mark the linked email unsubscribed (idempotent). Every send checks this first, so it applies at once. */
export async function unsubscribeAddress(env: Env, addressId: string, now = Date.now()) {
  const row = await env.DB.prepare(
    `UPDATE recipient_addresses SET unsubscribed_at = COALESCE(unsubscribed_at, ?2) WHERE id = ?1 RETURNING email`,
  )
    .bind(addressId, now)
    .first<{ email: string }>();
  return row ? { email: row.email } : null;
}

/** "dev@example.com" -> "d**@example.com": enough to recognise, not enough to harvest from a forwarded link. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  const local = email.slice(0, at);
  return `${local[0]}${"*".repeat(Math.min(Math.max(local.length - 1, 2), 6))}${email.slice(at)}`;
}

type C = Context<{ Bindings: Env }>;

const page = (env: Env, heading: string, bodyHtml: string, status = 200) =>
  htmlResponse(simplePage({ title: `${heading} · ${env.APP_NAME}`, heading, bodyHtml, appName: env.APP_NAME }), status);

const invalid = (env: Env) =>
  page(
    env,
    "This link is not valid",
    `<p>The unsubscribe link is incomplete or has been changed. Use the link from the most recent notification email.</p>`,
    404,
  );

/** GET /u/:token: confirmation page. Never changes anything. */
export async function unsubscribeConfirmPage(c: C) {
  const addressId = await verifyUnsubscribeToken(c.env, c.req.param("token"));
  if (!addressId) return invalid(c.env);
  const row = await c.env.DB.prepare(`SELECT email, unsubscribed_at FROM recipient_addresses WHERE id = ?1`)
    .bind(addressId)
    .first<{ email: string; unsubscribed_at: number | null }>();
  if (!row) return invalid(c.env);
  const who = escHtml(maskEmail(row.email));
  if (row.unsubscribed_at) {
    return page(
      c.env,
      "You are already unsubscribed",
      `<p>${who} no longer receives form submission emails from this ${escHtml(c.env.APP_NAME)} account.</p>` +
        `<p class="muted">To receive them again, ask the account owner to send you a new confirmation email.</p>`,
    );
  }
  return page(
    c.env,
    "Stop these emails?",
    `<p>${who} will stop receiving form submission emails from this ${escHtml(c.env.APP_NAME)} account, for all of its forms.</p>` +
      `<form method="post"><input type="hidden" name="List-Unsubscribe" value="One-Click"><button type="submit">Unsubscribe</button></form>` +
      `<p class="muted" style="margin-top:1rem">Changed your mind? Close this page and nothing changes.</p>`,
  );
}

/** POST /u/:token: one-click unsubscribe (mail clients) and the confirmation page's button. Idempotent. */
export async function unsubscribePost(c: C) {
  const addressId = await verifyUnsubscribeToken(c.env, c.req.param("token"));
  if (!addressId) return invalid(c.env);
  const done = await unsubscribeAddress(c.env, addressId);
  if (!done) return invalid(c.env);
  return page(
    c.env,
    "You are unsubscribed",
    `<p>${escHtml(maskEmail(done.email))} will no longer receive form submission emails from this ${escHtml(c.env.APP_NAME)} account.</p>` +
      `<p class="muted">Unsubscribed by mistake? Ask the account owner to send you a new confirmation email.</p>`,
  );
}
