import type { Env } from "./env";
import { lookupKey, normalizeAccessKey, type KeyLookup } from "./forms";
import { looksLikeEmail } from "./parse";
import { sendEmail } from "./mailer";
import { dashboardOrigin } from "./notifications/links";
import { DAY_MS, GRACE_PERIOD_DAYS } from "./retention";
import { shortDate, watchedFormsEmail } from "./email/templates/deletedForm";
import { contactAccessKey } from "../data/contactForm.mjs";

/**
 * Daily check of the form keys a site depends on: the contact page's key plus WFF_WATCH_FORM_KEYS. A key that
 * can't take messages (deleted, paused, blocked, unknown) gets reported by email the same day, before visitors
 * have to tell anyone. Runs on the first cron after WATCH_HOUR_UTC; a KV latch keeps it to once a day.
 */
export const WATCH_HOUR_UTC = 6;
const MAX_WATCHED = 50;

export interface WatchedKey {
  label: string | null;
  key: string;
}

/** "key" or "label=key" entries, comma or newline separated. Entries that aren't a key are returned as invalid. */
export function parseWatchList(raw: string | undefined): { keys: WatchedKey[]; invalid: string[] } {
  const keys: WatchedKey[] = [];
  const invalid: string[] = [];
  for (const part of (raw ?? "").split(/[,\n]/)) {
    const entry = part.trim();
    if (!entry) continue;
    const eq = entry.lastIndexOf("=");
    const label = eq > 0 ? entry.slice(0, eq).trim().slice(0, 80) || null : null;
    const key = normalizeAccessKey(eq > 0 ? entry.slice(eq + 1) : entry);
    if (key) keys.push({ label, key });
    else invalid.push(label ?? entry.slice(0, 80));
  }
  return { keys, invalid };
}

/** What is wrong with a key, in words for the report. null = it takes messages. */
export function describeProblem(found: KeyLookup): string | null {
  switch (found.kind) {
    case "live":
      if (found.form.status === "paused") return "paused, so it turns messages away. Resume it in the dashboard.";
      if (found.form.status === "blocked") return "blocked by an administrator, so it turns messages away.";
      return null;
    case "deleted":
      return (
        `deleted on ${shortDate(found.deletedAt)}, so it turns messages away. ` +
        `Restore it by ${shortDate(found.deletedAt + GRACE_PERIOD_DAYS * DAY_MS)} to keep its access key.`
      );
    case "account_deleted":
      return "its account is being deleted, so it turns messages away.";
    case "purged":
      return "deleted for good. The page needs the access key of a new form.";
    default:
      return "no form uses this access key. Check the key on the page.";
  }
}

interface Problem {
  label: string;
  problem: string;
  ownerId: string | null;
}

const ownerOf = (found: KeyLookup) => (found.kind === "live" ? found.form.ownerId : found.kind === "deleted" ? found.ownerId : null);
const nameOf = (found: KeyLookup) => (found.kind === "live" ? found.form.name : found.kind === "deleted" ? found.name : null);

export async function runWatch(env: Env, now = Date.now(), opts: { force?: boolean } = {}): Promise<{ checked: number; problems: number; emailed: number }> {
  const none = { checked: 0, problems: 0, emailed: 0 };
  const contact = contactAccessKey({ contactKey: env.CONTACT_ACCESS_KEY, siteHost: env.SITE_HOST });
  const parsed = parseWatchList(env.WATCH_FORM_KEYS);
  const watched: WatchedKey[] = [];
  const seen = new Set<string>();
  for (const w of [...(contact && normalizeAccessKey(contact) ? [{ label: "Contact page", key: normalizeAccessKey(contact)! }] : []), ...parsed.keys]) {
    if (seen.has(w.key) || watched.length >= MAX_WATCHED) continue;
    seen.add(w.key);
    watched.push(w);
  }
  if (!watched.length && !parsed.invalid.length) return none;

  // Once a day, from WATCH_HOUR_UTC. The latch is set when a run finishes, so a run that fails (D1 error, mail
  // service down) is tried again on the next cron instead of losing the day's report.
  const latch = `watch:${new Date(now).toISOString().slice(0, 10)}`;
  if (!opts.force) {
    if (new Date(now).getUTCHours() < WATCH_HOUR_UTC) return none;
    if (await env.CACHE.get(latch)) return none;
  }
  const finish = async (result: { checked: number; problems: number; emailed: number }, retry = false) => {
    if (!opts.force && !retry) await env.CACHE.put(latch, "1", { expirationTtl: 2 * 86_400 });
    return result;
  };

  const problems: Problem[] = parsed.invalid.map((label) => ({ label, problem: "not an access key. Fix the entry in WFF_WATCH_FORM_KEYS.", ownerId: null }));
  for (const w of watched) {
    const found = await lookupKey(env, w.key, now);
    const problem = describeProblem(found);
    if (!problem) continue;
    const name = nameOf(found);
    const label = `${w.label ?? (name ? `"${name}"` : "Form")} (key ${w.key.slice(0, 8)}…)`;
    problems.push({ label, problem, ownerId: ownerOf(found) });
  }
  if (!problems.length) return finish({ checked: watched.length, problems: 0, emailed: 0 });

  // Who hears about what: WATCH_ALERT_TO gets everything. Without it, each owner gets their own forms, and a key
  // with no owner left to tell (deleted for good, unknown, account being deleted) goes to the site's admins.
  const byEmail = new Map<string, Problem[]>();
  const add = (to: string, p: Problem) => byEmail.set(to, [...(byEmail.get(to) ?? []), p]);
  const alertTo = (env.WATCH_ALERT_TO ?? "").trim();
  if (alertTo && looksLikeEmail(alertTo)) {
    for (const p of problems) add(alertTo, p);
  } else {
    const ownerEmail = new Map<string, string | null>();
    let admins: string[] | null = null;
    for (const p of problems) {
      if (p.ownerId) {
        if (!ownerEmail.has(p.ownerId)) {
          const u = await env.DB.prepare(`SELECT email FROM users WHERE id = ?1 AND deleted_at IS NULL`).bind(p.ownerId).first<{ email: string | null }>();
          ownerEmail.set(p.ownerId, u?.email ?? null);
        }
        const to = ownerEmail.get(p.ownerId);
        if (to) {
          add(to, p);
          continue;
        }
      }
      admins ??= (
        await env.DB.prepare(`SELECT email FROM users WHERE role = 'admin' AND deleted_at IS NULL ORDER BY created_at LIMIT 5`).all<{ email: string | null }>()
      ).results.flatMap((r) => (r.email ? [r.email] : []));
      if (!admins.length) console.error("Watched form key problem with nobody to tell", p.label, p.problem);
      for (const to of admins) add(to, p);
    }
  }

  const origin = dashboardOrigin(env);
  const url = origin ? `${origin}/forms` : "";
  let emailed = 0;
  let retry = false;
  for (const [to, list] of byEmail) {
    const mail = watchedFormsEmail({ appName: env.APP_NAME, problems: list, url });
    const res = await sendEmail(env, { from: { email: env.MAIL_FROM, name: env.APP_NAME }, to, ...mail });
    if (res.ok) emailed++;
    else {
      console.error("Watch email failed", res.error);
      if (!res.permanent) retry = true; // try the day's report again on the next cron
    }
  }
  return finish({ checked: watched.length, problems: problems.length, emailed }, retry);
}
