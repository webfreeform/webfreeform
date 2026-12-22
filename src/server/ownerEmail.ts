import type { Env } from "./env";
import { sendEmail } from "./mailer";

/**
 * Send one account email per owner, kind and period, however often this runs. The owner_email_log row is claimed
 * first. It is given back when the email may still go out later (a temporary error, or a crash while building it), and
 * kept when it went out, when the address can never receive it, or when `build` returns null (not wanted).
 * True when an email was sent.
 */
export async function sendOwnerEmailOnce(
  env: Env,
  o: { ownerId: string; to: string; kind: string; period: string },
  build: () => Promise<{ subject: string; text: string; html: string } | null>,
  now = Date.now(),
): Promise<boolean> {
  const claim = await env.DB.prepare(`INSERT INTO owner_email_log (owner_id, kind, period, sent_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO NOTHING`)
    .bind(o.ownerId, o.kind, o.period, now)
    .run();
  if (!claim.meta.changes) return false;
  const release = () =>
    env.DB.prepare(`DELETE FROM owner_email_log WHERE owner_id = ?1 AND kind = ?2 AND period = ?3`).bind(o.ownerId, o.kind, o.period).run();
  try {
    const mail = await build();
    if (!mail) return false;
    const res = await sendEmail(env, { from: { email: env.MAIL_FROM, name: env.APP_NAME }, to: o.to, ...mail });
    if (res.ok) return true;
    console.error(`${o.kind} email failed`, res.error);
    if (!res.permanent) await release();
    return false;
  } catch (err) {
    await release().catch(() => undefined);
    throw err;
  }
}
