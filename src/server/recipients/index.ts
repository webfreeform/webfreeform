import { AppError, bad, normEmail, notFound } from "../app/errors";
import { getPlan } from "../app/plans";
import { verifyRecipientEmail } from "../email/templates/verifyRecipient";
import type { BulkEmailFormsResult, EmailFormUsage, EmailFormsData, LinkedEmail, RecipientTokenInfo } from "../app/types";
import type { Env } from "../env";
import { ADDRESS_STATUS_SQL } from "../forms";
import { newId, sha256Hex } from "../ids";
import { sendEmail } from "../mailer";
import { DAY, MINUTE, looksLikeToken, randomToken } from "../auth/tokens";

const VERIFY_TTL_MS = DAY;
const RESEND_GAP_MS = 10 * MINUTE;
const MAX_ADDRESSES = 20; // linked emails per account
const MAX_INVITES_PER_DAY = 10; // verification emails per account per 24 h
const MAX_INVITES_PER_TARGET = 3; // other accounts that emailed one target address in 30 days (T04)
const MAX_OWN_SENDS_PER_TARGET = 5; // emails from one account to one target address in 30 days
const TARGET_WINDOW_MS = 30 * DAY;

export async function listLinkedEmails(env: Env, owner: { id: string; email: string }): Promise<LinkedEmail[]> {
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.email, a.verified_at, a.verification_sent_at, a.created_at, ${ADDRESS_STATUS_SQL} AS status,
            (SELECT COUNT(*) FROM form_recipients fr JOIN forms f ON f.id = fr.form_id
              WHERE fr.address_id = a.id AND f.deleted_at IS NULL) AS form_count
       FROM recipient_addresses a WHERE a.owner_id = ?1 ORDER BY a.created_at`,
  )
    .bind(owner.id)
    .all<Record<string, any>>();
  return results.map((r) => ({
    id: r.id,
    email: r.email,
    status: r.status,
    verifiedAt: r.verified_at,
    verificationSentAt: r.verification_sent_at,
    createdAt: r.created_at,
    formCount: r.form_count,
    isAccountEmail: String(r.email).toLowerCase() === owner.email.toLowerCase(),
  }));
}

/**
 * Send (or re-send) the confirmation email for a linked address. Both limits count the verification_sends
 * log (migration 0008), which removing an address does not touch, so remove-and-re-add cannot reset them.
 * Per target address: at most MAX_INVITES_PER_TARGET other accounts in 30 days (so one account cannot lock an
 * address for everyone), and at most MAX_OWN_SENDS_PER_TARGET sends from this account, resends included.
 */
async function sendVerification(env: Env, origin: string, owner: { id: string; email: string }, addressId: string, email: string) {
  const now = Date.now();
  const token = randomToken();
  const tokenId = await sha256Hex(token);
  const sendId = newId("vs");
  // The limits are checked inside the log insert: one statement, so concurrent requests from several accounts
  // cannot all pass a check that each read before any of them wrote (security review 2026-12-13: five
  // simultaneous accounts got five emails past a cap of three). Everything else in the batch only happens
  // when that row was written.
  const [logged] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO verification_sends (id, owner_id, email, created_at)
       SELECT ?1, ?2, ?3, ?4
        WHERE (SELECT COUNT(*) FROM verification_sends WHERE owner_id = ?2 AND created_at > ?5) < ?6
          AND (SELECT COUNT(DISTINCT owner_id) FROM verification_sends WHERE email = ?3 AND created_at > ?7 AND owner_id <> ?2) < ?8
          AND (SELECT COUNT(*) FROM verification_sends WHERE email = ?3 AND created_at > ?7 AND owner_id = ?2) < ?9`,
    ).bind(sendId, owner.id, email, now, now - DAY, MAX_INVITES_PER_DAY, now - TARGET_WINDOW_MS, MAX_INVITES_PER_TARGET, MAX_OWN_SENDS_PER_TARGET),
    // Older pending links for this address stop working.
    env.DB.prepare(
      `UPDATE email_tokens SET used_at = ?2 WHERE address_id = ?1 AND purpose = 'verify_recipient' AND used_at IS NULL
          AND EXISTS (SELECT 1 FROM verification_sends WHERE id = ?3)`,
    ).bind(addressId, now, sendId),
    env.DB.prepare(
      `INSERT INTO email_tokens (id, purpose, email, user_id, address_id, expires_at, created_at)
       SELECT ?1, 'verify_recipient', ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM verification_sends WHERE id = ?7)`,
    ).bind(tokenId, email, owner.id, addressId, now + VERIFY_TTL_MS, now, sendId),
    env.DB.prepare(
      `UPDATE recipient_addresses SET verification_sent_at = ?3
        WHERE id = ?1 AND owner_id = ?2 AND EXISTS (SELECT 1 FROM verification_sends WHERE id = ?4)`,
    ).bind(addressId, owner.id, now, sendId),
  ]);
  if (!logged?.meta?.changes) {
    const daily = await env.DB.prepare(`SELECT COUNT(*) AS n FROM verification_sends WHERE owner_id = ?1 AND created_at > ?2`)
      .bind(owner.id, now - DAY)
      .first<{ n: number }>();
    if ((daily?.n ?? 0) >= MAX_INVITES_PER_DAY) throw new AppError(429, "You have sent many verification emails today. Try again tomorrow.");
    throw new AppError(429, "This address has received several verification requests recently. Try again later.");
  }
  const mail = verifyRecipientEmail({ appName: env.APP_NAME, ownerEmail: owner.email, url: `${origin}/r/${token}`, hours: 24 });
  const res = await sendEmail(env, { from: { email: env.MAIL_FROM, name: env.APP_NAME }, to: email, ...mail });
  if (!res.ok) throw new AppError(409, "We could not send the verification email. Check the address and try again.");
}

export async function addLinkedEmail(env: Env, origin: string, owner: { id: string; email: string }, rawEmail: unknown) {
  const email = normEmail(rawEmail);
  const existing = await env.DB.prepare(
    `SELECT a.id, a.verification_sent_at, ${ADDRESS_STATUS_SQL} AS status FROM recipient_addresses a WHERE a.owner_id = ?1 AND a.email = ?2`,
  )
    .bind(owner.id, email)
    .first<{ id: string; verification_sent_at: number | null; status: LinkedEmail["status"] }>();

  if (existing) {
    if (existing.status === "verified") throw new AppError(409, "This email is already linked and verified.", "email");
    if (existing.verification_sent_at && Date.now() - existing.verification_sent_at < RESEND_GAP_MS) {
      throw new AppError(429, "A verification email was sent a few minutes ago. Check the inbox, or try again in 10 minutes.", "email");
    }
    // Re-adding an address that opted out or bounced needs a fresh confirmation.
    await env.DB.prepare(`UPDATE recipient_addresses SET verified_at = NULL WHERE id = ?1 AND owner_id = ?2`).bind(existing.id, owner.id).run();
    await sendVerification(env, origin, owner, existing.id, email);
    return { id: existing.id };
  }

  const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM recipient_addresses WHERE owner_id = ?1`).bind(owner.id).first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_ADDRESSES) throw new AppError(403, `You can link up to ${MAX_ADDRESSES} emails.`, "email");

  const id = newId("adr");
  await env.DB.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, created_at) VALUES (?1, ?2, ?3, ?4)`)
    .bind(id, owner.id, email, Date.now())
    .run();
  await sendVerification(env, origin, owner, id, email);
  return { id };
}

export async function resendVerification(env: Env, origin: string, owner: { id: string; email: string }, addressId: string) {
  const row = await env.DB.prepare(
    `SELECT a.id, a.email, a.verification_sent_at, ${ADDRESS_STATUS_SQL} AS status FROM recipient_addresses a WHERE a.id = ?1 AND a.owner_id = ?2`,
  )
    .bind(addressId, owner.id)
    .first<{ id: string; email: string; verification_sent_at: number | null; status: LinkedEmail["status"] }>();
  if (!row) throw notFound("Linked email not found.");
  if (row.status === "verified") throw bad("This email is already verified.");
  if (row.verification_sent_at && Date.now() - row.verification_sent_at < RESEND_GAP_MS) {
    throw new AppError(429, "You can resend once every 10 minutes.");
  }
  await sendVerification(env, origin, owner, row.id, row.email);
}

/** Remove a linked email: unlink it from every form, retire its tokens, then delete it (FKs are NO ACTION). */
export async function removeLinkedEmail(env: Env, ownerId: string, addressId: string) {
  const row = await env.DB.prepare(`SELECT id FROM recipient_addresses WHERE id = ?1 AND owner_id = ?2`).bind(addressId, ownerId).first();
  if (!row) throw notFound("Linked email not found.");
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM form_recipients WHERE address_id = (SELECT id FROM recipient_addresses WHERE id = ?1 AND owner_id = ?2)`,
    ).bind(addressId, ownerId),
    env.DB.prepare(
      `DELETE FROM email_tokens WHERE address_id = (SELECT id FROM recipient_addresses WHERE id = ?1 AND owner_id = ?2)`,
    ).bind(addressId, ownerId),
    env.DB.prepare(`DELETE FROM recipient_addresses WHERE id = ?1 AND owner_id = ?2`).bind(addressId, ownerId),
  ]);
}

/** Read-only look at a recipient token (GET-safe: never consumes it, so mail scanners can't use it up). */
export async function peekRecipientToken(env: Env, token: unknown): Promise<RecipientTokenInfo | null> {
  if (!looksLikeToken(token)) return null;
  const row = await env.DB.prepare(
    `SELECT t.email, t.expires_at, t.used_at, u.email AS owner_email, a.verified_at
       FROM email_tokens t JOIN users u ON u.id = t.user_id JOIN recipient_addresses a ON a.id = t.address_id
      WHERE t.id = ?1 AND t.purpose = 'verify_recipient'`,
  )
    .bind(await sha256Hex(token))
    .first<{ email: string; expires_at: number; used_at: number | null; owner_email: string; verified_at: number | null }>();
  if (!row) return null;
  return {
    email: row.email,
    ownerEmail: row.owner_email,
    state: row.used_at ? (row.verified_at ? "confirmed" : "used") : row.expires_at < Date.now() ? "expired" : "valid",
  };
}

/** Confirm a recipient (single use). The link came out of that inbox, so an old bounce or opt-out no longer holds. */
export async function confirmRecipient(env: Env, token: unknown) {
  if (!looksLikeToken(token)) throw bad("This link is not valid.");
  const now = Date.now();
  const used = await env.DB.prepare(
    `UPDATE email_tokens SET used_at = ?2
      WHERE id = ?1 AND purpose = 'verify_recipient' AND used_at IS NULL AND expires_at > ?2
      RETURNING address_id, user_id, email`,
  )
    .bind(await sha256Hex(token), now)
    .first<{ address_id: string; user_id: string; email: string }>();
  if (!used) throw new AppError(410, "This link has expired or was already used. Ask the account owner to send a new one.");
  await env.DB.prepare(
    `UPDATE recipient_addresses SET verified_at = ?3, unsubscribed_at = NULL, bounced_at = NULL WHERE id = ?1 AND owner_id = ?2`,
  )
    .bind(used.address_id, used.user_id, now)
    .run();
  return { email: used.email };
}

const MAX_BULK_FORMS = 500;

async function ownedAddress(env: Env, ownerId: string, addressId: string) {
  const row = await env.DB.prepare(
    `SELECT a.id, a.email, ${ADDRESS_STATUS_SQL} AS status FROM recipient_addresses a WHERE a.id = ?1 AND a.owner_id = ?2`,
  )
    .bind(addressId, ownerId)
    .first<{ id: string; email: string; status: LinkedEmail["status"] }>();
  if (!row) throw notFound("Linked email not found.");
  return row;
}

/** Every live form of the owner, with whether this linked email receives it (Web3Forms' "usage" per email). */
export async function emailFormUsage(env: Env, owner: { id: string; plan: string }, addressId: string): Promise<EmailFormsData> {
  await ownedAddress(env, owner.id, addressId);
  const { results } = await env.DB.prepare(
    `SELECT f.id, f.name, f.website, fr.delivery, fr.address_id IS NOT NULL AS linked,
            (SELECT COUNT(*) FROM form_recipients x WHERE x.form_id = f.id) AS recipient_count
       FROM forms f LEFT JOIN form_recipients fr ON fr.form_id = f.id AND fr.address_id = ?2
      WHERE f.owner_id = ?1 AND f.deleted_at IS NULL
      ORDER BY f.name COLLATE NOCASE`,
  )
    .bind(owner.id, addressId)
    .all<{ id: string; name: string; website: string | null; delivery: string | null; linked: number; recipient_count: number }>();
  const plan = await getPlan(env, owner.plan);
  const forms: EmailFormUsage[] = results.map((r) => ({
    id: r.id,
    name: r.name,
    website: r.website,
    linked: r.linked === 1,
    delivery: r.linked === 1 ? (r.delivery === "cc" || r.delivery === "bcc" ? r.delivery : "to") : null,
    recipientCount: r.recipient_count,
  }));
  return { forms, recipientsPerForm: plan.recipientsPerForm };
}

/**
 * Add one linked email to many forms and take it off others, in one batch. The add and the remove are each one
 * conditional statement, so the plan's recipients-per-form limit and the "keep one To recipient" rule hold even
 * when another save lands at the same time; forms they refuse come back in `skipped` with a reason.
 * Removing also drops that recipient's CC/BCC role and routing rule on the form (they live on the same row).
 */
export async function bulkSetEmailForms(
  env: Env,
  owner: { id: string; plan: string },
  addressId: string,
  input: { add?: unknown; remove?: unknown },
): Promise<BulkEmailFormsResult> {
  const ids = (v: unknown, field: string) => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > MAX_BULK_FORMS || v.some((x) => typeof x !== "string" || x.length > 40)) throw bad("Invalid form list.", field);
    return [...new Set(v as string[])];
  };
  const add = ids(input.add, "add");
  const remove = ids(input.remove, "remove");
  if (add.some((id) => remove.includes(id))) throw bad("A form can't be in both lists.", "add");
  if (add.length === 0 && remove.length === 0) return { added: [], removed: [], skipped: [] };

  const addr = await ownedAddress(env, owner.id, addressId);
  if (add.length && addr.status !== "verified") {
    throw bad("Only a verified email can be added to forms.", "add");
  }
  const plan = await getPlan(env, owner.plan);
  const touched = JSON.stringify([...add, ...remove]);
  // Before and after: which of the named forms exist (live, this owner's) and have this email.
  const state = async () => {
    const { results } = await env.DB.prepare(
      `SELECT f.id, f.name,
              EXISTS (SELECT 1 FROM form_recipients x WHERE x.form_id = f.id AND x.address_id = ?2) AS linked
         FROM forms f WHERE f.owner_id = ?1 AND f.deleted_at IS NULL AND f.id IN (SELECT value FROM json_each(?3))`,
    )
      .bind(owner.id, addressId, touched)
      .all<{ id: string; name: string; linked: number }>();
    return new Map(results.map((r) => [r.id, r]));
  };
  const before = await state();
  // Set-based (json_each), so any number of forms stays within D1's bound-parameter limit.
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO form_recipients (form_id, address_id, created_at)
       SELECT f.id, ?2, ?3 FROM forms f
        WHERE f.owner_id = ?4 AND f.deleted_at IS NULL AND f.id IN (SELECT value FROM json_each(?1))
          AND (SELECT COUNT(*) FROM form_recipients x WHERE x.form_id = f.id) < ?5`,
    ).bind(JSON.stringify(add), addressId, Date.now(), owner.id, plan.recipientsPerForm),
    env.DB.prepare(
      `DELETE FROM form_recipients
        WHERE address_id = ?2
          AND form_id IN (SELECT id FROM forms WHERE owner_id = ?3 AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?1)))
          AND EXISTS (SELECT 1 FROM form_recipients x WHERE x.form_id = form_recipients.form_id AND x.address_id <> ?2 AND x.delivery = 'to')`,
    ).bind(JSON.stringify(remove), addressId, owner.id),
  ]);
  const after = await state();

  const added: string[] = [];
  const removed: string[] = [];
  const skipped: BulkEmailFormsResult["skipped"] = [];
  for (const id of add) {
    const was = before.get(id);
    const now = after.get(id);
    if (!was || !now) skipped.push({ id, name: null, reason: "not_found" });
    else if (was.linked !== 1 && now.linked === 1) added.push(id);
    else if (now.linked !== 1) skipped.push({ id, name: now.name, reason: "limit" }); // already on it = nothing to do
  }
  for (const id of remove) {
    const was = before.get(id);
    const now = after.get(id);
    if (!was || !now) skipped.push({ id, name: null, reason: "not_found" });
    else if (was.linked === 1 && now.linked !== 1) removed.push(id);
    else if (now.linked === 1) skipped.push({ id, name: now.name, reason: "last_recipient" });
  }
  return { added, removed, skipped };
}
