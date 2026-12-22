import type { Env } from "./env";
import { featureLimits, type ApiScope } from "./app/features";
import { AppError, bad, notFound } from "./app/errors";
import type { ApiKeyCreated, ApiKeyInfo } from "./app/types";
import { API_KEY_RE } from "./app/validation";
import { newId } from "./ids";

/**
 * API keys for the public /v1 API (docs/plan/11-feature-parity.md WP4, docs/plan/04-security.md T44, R-AUTH-8).
 *
 * Format: `wff_live_` + 43 random base62 characters (about 256 bits) + a 6-character base62 CRC32 of those 43
 * characters, so secret scanners can recognise a real key without asking us. Stored as HMAC-SHA256 under an
 * HKDF subkey of SECRET_KEY (`wff/apikey/v1`), never in clear; the full key is returned once, on create.
 * Scopes and form ids are immutable (a D1 trigger enforces it). Revocation sets revoked_at and drops the KV
 * auth cache entry, so a revoked key stops working within the cache TTL (60 s).
 */

export const KEY_PREFIX = "wff_live_";
const BODY_LEN = 43;
const CHECK_LEN = 6;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** Characters of the random part kept for display (T44: an 8-character prefix). */
const DISPLAY_CHARS = 8;
/** KV auth cache: positive and negative entries. Revocation is visible after at most this long. */
export const AUTH_CACHE_TTL = 60;
/** last_used_at and last_used_ip_hash are written at most this often per key. */
const TOUCH_EVERY_MS = 60 * 60_000;
/** Revoked and expired keys stay in the list this long, then drop out of the dashboard. */
const SHOW_REVOKED_MS = 30 * 86_400_000;

const enc = new TextEncoder();

// ------------------------------------------------------------------------------------------------ format

function randomBase62(n: number): string {
  // Rejection sampling: bytes >= 248 are discarded so every character is equally likely.
  let out = "";
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) {
      if (b < 248 && out.length < n) out += BASE62[b % 62];
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(s: string): number {
  let c = 0xffffffff;
  for (const b of enc.encode(s)) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** CRC32 as 6 base62 characters (62^6 > 2^32), zero-padded. */
export function checksum(body: string): string {
  let n = crc32(body);
  let out = "";
  for (let i = 0; i < CHECK_LEN; i++) {
    out = BASE62[n % 62] + out;
    n = Math.floor(n / 62);
  }
  return out;
}

export function generateApiKey(): string {
  const body = randomBase62(BODY_LEN);
  return `${KEY_PREFIX}${body}${checksum(body)}`;
}

/** Shape and checksum only; no lookup. Lets us reject typos and random strings before touching KV or D1. */
export function isWellFormedKey(key: string): boolean {
  if (!API_KEY_RE.test(key)) return false;
  const body = key.slice(KEY_PREFIX.length, KEY_PREFIX.length + BODY_LEN);
  return key.slice(KEY_PREFIX.length + BODY_LEN) === checksum(body);
}

export const displayPrefix = (key: string) => key.slice(0, KEY_PREFIX.length + DISPLAY_CHARS);

/** Every well-formed key that appears anywhere in a URL's query string (names or values, decoded or not). */
export function keysInQuery(search: string): string[] {
  if (!search) return [];
  let text = search;
  try {
    text += ` ${decodeURIComponent(search.replace(/\+/g, " "))}`;
  } catch {
    /* malformed escapes: the raw text is still scanned */
  }
  const found = new Set<string>();
  for (const m of text.matchAll(/wff_live_[A-Za-z0-9]{49}/g)) if (isWellFormedKey(m[0])) found.add(m[0]);
  return [...found];
}

// ------------------------------------------------------------------------------------------------ hashing

const subkeys = new Map<string, Promise<CryptoKey>>();

/**
 * HKDF-SHA256(SECRET_KEY, salt "webfreeform", info) as an HMAC key (R-SEC-2). Cached per isolate.
 * API keys use info "wff/apikey/v1"; OAuth tokens and codes use "wff/oauth/v1" (src/server/oauth).
 */
function hmacSubkey(secret: string, info: string): Promise<CryptoKey> {
  const id = `${info}\u0000${secret}`;
  let k = subkeys.get(id);
  if (!k) {
    k = crypto.subtle
      .importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"])
      .then((base) =>
        crypto.subtle.deriveKey(
          { name: "HKDF", hash: "SHA-256", salt: enc.encode("webfreeform"), info: enc.encode(info) },
          base,
          { name: "HMAC", hash: "SHA-256", length: 256 },
          false,
          ["sign"],
        ),
      );
    subkeys.set(id, k);
  }
  return k;
}

/** Hex HMAC of `value` under the HKDF subkey for `info`. */
export async function subkeyHmac(env: Pick<Env, "SECRET_KEY">, info: string, value: string): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacSubkey(env.SECRET_KEY, info), enc.encode(value)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const hashApiKey = (env: Pick<Env, "SECRET_KEY">, key: string): Promise<string> => subkeyHmac(env, "wff/apikey/v1", key);

const cacheKey = (hash: string) => `apikey:${hash}`;

// ------------------------------------------------------------------------------------------------ dashboard

interface KeyRow {
  id: string;
  name: string;
  prefix: string;
  scopes: string;
  form_ids: string | null;
  last_used_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

function parseList(json: string | null): string[] | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toInfo(r: KeyRow): ApiKeyInfo {
  return {
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scopes: (parseList(r.scopes) ?? []) as ApiScope[],
    formIds: parseList(r.form_ids),
    lastUsedAt: r.last_used_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    createdAt: r.created_at,
  };
}

const ACTIVE_SQL = `kind = 'key' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?2)`;

/** Active keys, plus keys revoked or expired in the last 30 days (shown greyed out). Newest first. */
export async function listApiKeys(env: Env, ownerId: string, now = Date.now()): Promise<ApiKeyInfo[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, name, prefix, scopes, form_ids, last_used_at, expires_at, revoked_at, created_at
       FROM api_keys
      WHERE user_id = ?1 AND kind = 'key' AND (revoked_at IS NULL OR revoked_at > ?3) AND (expires_at IS NULL OR expires_at > ?3)
      ORDER BY created_at DESC, id DESC LIMIT 100`,
  )
    .bind(ownerId, now, now - SHOW_REVOKED_MS)
    .all<KeyRow>();
  return results.map(toInfo);
}

export interface CreateKeyInput {
  name: string;
  scopes: string[];
  formIds?: string[] | null;
  expiresInDays?: number | null;
}

/** Create a key for the workspace owner. The returned `key` is the only time the full value exists outside the caller. */
export async function createApiKey(env: Env, owner: { id: string; plan: string }, input: CreateKeyInput, now = Date.now()): Promise<ApiKeyCreated> {
  const limits = featureLimits(owner.plan).api;
  if (!limits.enabled || limits.maxKeys <= 0) throw new AppError(403, "API keys are not included in your plan.");

  const name = input.name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!name) throw bad("Give the key a name.", "name");
  const scopes = [...new Set(input.scopes)].sort() as ApiScope[];
  for (const s of scopes) if (!limits.scopes.includes(s)) throw bad("Your plan does not include this permission.", "scopes");
  if (!scopes.includes("submissions:read")) throw bad("Keys always include submissions:read.", "scopes");

  let formIds: string[] | null = null;
  if (input.formIds && input.formIds.length > 0) {
    formIds = [...new Set(input.formIds)];
    const { results } = await env.DB.prepare(
      `SELECT id FROM forms WHERE owner_id = ?1 AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?2))`,
    )
      .bind(owner.id, JSON.stringify(formIds))
      .all<{ id: string }>();
    if (results.length !== formIds.length) throw bad("One of the chosen forms no longer exists.", "formIds");
  } else if (input.formIds && input.formIds.length === 0) {
    throw bad("Pick at least one form, or allow all forms.", "formIds");
  }

  const active = await env.DB.prepare(`SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ?1 AND ${ACTIVE_SQL}`)
    .bind(owner.id, now)
    .first<{ n: number }>();
  if ((active?.n ?? 0) >= limits.maxKeys) {
    throw new AppError(409, `You can have up to ${limits.maxKeys} active keys. Revoke one to create another.`);
  }

  const key = generateApiKey();
  const id = newId("key", now);
  const expiresAt = input.expiresInDays ? now + input.expiresInDays * 86_400_000 : null;
  const row: KeyRow = {
    id,
    name: name.slice(0, 60),
    prefix: displayPrefix(key),
    scopes: JSON.stringify(scopes),
    form_ids: formIds ? JSON.stringify(formIds) : null,
    last_used_at: null,
    expires_at: expiresAt,
    revoked_at: null,
    created_at: now,
  };
  await env.DB.prepare(
    `INSERT INTO api_keys (id, user_id, name, prefix, key_hash, scopes, form_ids, expires_at, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  )
    .bind(id, owner.id, row.name, row.prefix, await hashApiKey(env, key), row.scopes, row.form_ids, expiresAt, now)
    .run();
  return { apiKey: toInfo(row), key };
}

/** Revoke one of the owner's keys. Other owners' ids are "not found" (T55). Revoking twice is fine. */
export async function revokeApiKey(env: Env, ownerId: string, id: string, now = Date.now()): Promise<void> {
  const row = await env.DB.prepare(`SELECT key_hash, revoked_at FROM api_keys WHERE id = ?1 AND user_id = ?2 AND kind = 'key'`)
    .bind(id, ownerId)
    .first<{ key_hash: string; revoked_at: number | null }>();
  if (!row) throw notFound("API key not found.");
  if (row.revoked_at === null) {
    await env.DB.prepare(`UPDATE api_keys SET revoked_at = ?3 WHERE id = ?1 AND user_id = ?2 AND revoked_at IS NULL`).bind(id, ownerId, now).run();
  }
  await env.CACHE.delete(cacheKey(row.key_hash));
}

// ------------------------------------------------------------------------------------------------ /v1 auth

/**
 * What /v1 and /mcp know about the caller. `ownerId` is the workspace every query is scoped to. An OAuth access
 * token on /mcp resolves to the same shape, with `id` = its grant (an api_keys row of kind 'oauth').
 */
export interface ApiKeyAuth {
  id: string;
  ownerId: string;
  plan: string;
  scopes: ApiScope[];
  /** null = every form of the workspace. */
  formIds: string[] | null;
  expiresAt: number | null;
}

export type AuthResult = { ok: true; key: ApiKeyAuth } | { ok: false; reason: "invalid" | "expired" | "revoked" };

/**
 * Look a presented key up: format and checksum first (no I/O), then the KV cache, then D1. Revoked keys, keys of
 * blocked or deleted accounts, and unknown keys are all "invalid" or "revoked"; nothing tells a caller whether a
 * key ever existed beyond that.
 */
export async function authenticateKey(env: Env, key: string, now = Date.now()): Promise<AuthResult> {
  if (!isWellFormedKey(key)) return { ok: false, reason: "invalid" };
  const hash = await hashApiKey(env, key);
  let auth: ApiKeyAuth | 0 | null = null;
  try {
    auth = await env.CACHE.get<ApiKeyAuth | 0>(cacheKey(hash), "json");
  } catch {
    auth = null;
  }
  if (auth === 0) return { ok: false, reason: "invalid" };
  if (!auth) {
    const row = await env.DB.prepare(
      `SELECT k.id, k.user_id, k.scopes, k.form_ids, k.expires_at, k.revoked_at, COALESCE(u.plan, 'free') AS plan
         FROM api_keys k JOIN users u ON u.id = k.user_id
        WHERE k.key_hash = ?1 AND k.kind = 'key' AND u.deleted_at IS NULL AND COALESCE(u.status, 'active') = 'active'`,
    )
      .bind(hash)
      .first<{ id: string; user_id: string; scopes: string; form_ids: string | null; expires_at: number | null; revoked_at: number | null; plan: string }>();
    if (!row || row.revoked_at !== null) {
      await env.CACHE.put(cacheKey(hash), "0", { expirationTtl: AUTH_CACHE_TTL }).catch(() => {});
      return { ok: false, reason: row ? "revoked" : "invalid" };
    }
    auth = {
      id: row.id,
      ownerId: row.user_id,
      plan: row.plan,
      scopes: (parseList(row.scopes) ?? []) as ApiScope[],
      formIds: parseList(row.form_ids),
      expiresAt: row.expires_at,
    };
    await env.CACHE.put(cacheKey(hash), JSON.stringify(auth), { expirationTtl: AUTH_CACHE_TTL }).catch(() => {});
  }
  if (auth.expiresAt !== null && auth.expiresAt <= now) return { ok: false, reason: "expired" };
  return { ok: true, key: auth };
}

/**
 * A key was seen somewhere it must never be (a URL query string): revoke it at once (T44). Returns true when a
 * live key was revoked. Works on the hash, so the caller never needs to know whose key it was.
 */
export async function revokeLeakedKey(env: Env, key: string, now = Date.now()): Promise<boolean> {
  if (!isWellFormedKey(key)) return false;
  const hash = await hashApiKey(env, key);
  const row = await env.DB.prepare(`UPDATE api_keys SET revoked_at = ?2 WHERE key_hash = ?1 AND kind = 'key' AND revoked_at IS NULL RETURNING id`)
    .bind(hash, now)
    .first<{ id: string }>();
  await env.CACHE.delete(cacheKey(hash));
  if (row) console.warn("api key revoked: seen in a query string", row.id);
  return !!row;
}

/** Record use: at most once per hour per key, with the HMAC of the caller's IP (never the IP itself). */
export async function touchApiKey(env: Env, keyId: string, ipHash: string | null, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    `UPDATE api_keys SET last_used_at = ?2, last_used_ip_hash = ?3 WHERE id = ?1 AND (last_used_at IS NULL OR last_used_at < ?4)`,
  )
    .bind(keyId, now, ipHash, now - TOUCH_EVERY_MS)
    .run();
}

export const hasScope = (key: ApiKeyAuth, scope: ApiScope) => key.scopes.includes(scope);
