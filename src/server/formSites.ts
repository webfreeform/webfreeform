import type { Env } from "./env";
import { AppError } from "./app/errors";
import type { AdminUser, FormSite, FormSiteKind, FormSitesData, SiteRefusal } from "./app/types";
import { invalidateForm, MAX_ALLOWED_DOMAINS, normDomains } from "./app/forms";
import { hostMatches, hostOf, isLocalHost, parseAllowedDomains } from "./origin";
import { DAY_MS } from "./retention";

/**
 * Which websites a form is used on (form_sites, migration 0025).
 *
 * A form only talks to us when someone sends it, so a page nobody has submitted yet is not listed. The host comes
 * from the Origin or Referer header, which a script can set to anything: it is shown as text, never as a link or in
 * an email, and the rows per form are capped (the oldest go first).
 */
export const MAX_SITES = 50;
/** Hosts that never got a message through. Capped on their own, so made-up ones can't push out the real sites. */
export const MAX_REFUSED_SITES = 20;
/** How long a second website on a form counts as new, unless the owner says it's theirs. */
export const NEW_SITE_DAYS = 14;

/** Host of a header value, or null when it isn't an http(s) address or is too long to be a host name. */
export function siteHost(value: string | null | undefined): string | null {
  const host = hostOf(value);
  return host && host.length <= 253 ? host : null;
}

/** Drop the oldest rows over the cap. `refused` picks the group: hosts with no message, or the ones with some. */
const trim = (env: Env, formId: string, refused: boolean) =>
  env.DB.prepare(
    `DELETE FROM form_sites WHERE form_id = ?1 AND (messages = 0) = ?2 AND host NOT IN (
       SELECT host FROM form_sites WHERE form_id = ?1 AND (messages = 0) = ?2 ORDER BY last_at DESC, host LIMIT ?3)`,
  ).bind(formId, refused ? 1 : 0, refused ? MAX_REFUSED_SITES : MAX_SITES);

/** A stored, clean submission. Called once per submission by the consumer. */
export async function recordSiteMessage(env: Env, s: { formId: string; ownerId: string; siteUrl: string | null; createdAt: number }) {
  const host = siteHost(s.siteUrl);
  if (!host) return;
  const row = await env.DB.prepare(
    `INSERT INTO form_sites (form_id, host, owner_id, messages, first_at, last_at, last_message_at) VALUES (?1, ?2, ?3, 1, ?4, ?4, ?4)
     ON CONFLICT(form_id, host) DO UPDATE SET messages = messages + 1, last_at = MAX(last_at, excluded.last_at),
            last_message_at = MAX(COALESCE(last_message_at, 0), excluded.last_message_at)
     RETURNING messages`,
  )
    .bind(s.formId, host, s.ownerId, s.createdAt)
    .first<{ messages: number }>();
  if (row?.messages === 1) await trim(env, s.formId, false).run(); // only a new site can push the list over the cap
}

/** A submission /submit refused. Called after the response (waitUntil), so it never slows the visitor down. */
export async function recordSiteRefusal(env: Env, form: { formId: string; ownerId: string }, origin: string | null, reason: SiteRefusal, now = Date.now()) {
  const host = siteHost(origin);
  if (!host) return;
  const row = await env.DB.prepare(
    `INSERT INTO form_sites (form_id, host, owner_id, turned_away, first_at, last_at, last_refusal, last_refusal_at) VALUES (?1, ?2, ?3, 1, ?4, ?4, ?5, ?4)
     ON CONFLICT(form_id, host) DO UPDATE SET turned_away = turned_away + 1, last_at = MAX(last_at, excluded.last_at),
            last_refusal = excluded.last_refusal, last_refusal_at = excluded.last_refusal_at
     RETURNING messages, turned_away`,
  )
    .bind(form.formId, host, form.ownerId, now, reason)
    .first<{ messages: number; turned_away: number }>();
  if (row?.turned_away === 1 && row.messages === 0) await trim(env, form.formId, true).run();
}

/** Private and link-local addresses, and the names people use for them: a developer's own machine or network. */
const isTestHost = (host: string) =>
  isLocalHost(host) ||
  /\.(local|test|internal|lan)$/.test(host) ||
  /^(10|127)(\.\d{1,3}){3}$/.test(host) ||
  /^192\.168(\.\d{1,3}){2}$/.test(host) ||
  /^172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}$/.test(host) ||
  /^\[(f[cd]|fe80)/.test(host);

export function siteKind(host: string, dashboardHost: string | null): FormSiteKind {
  if (dashboardHost && host === dashboardHost) return "dashboard";
  return isTestHost(host) ? "test" : "site";
}

interface Row {
  host: string;
  messages: number;
  turned_away: number;
  first_at: number;
  last_at: number;
  last_message_at: number | null;
  last_refusal: SiteRefusal | null;
  last_refusal_at: number | null;
  reviewed_at: number | null;
}

async function ownForm(env: Env, ownerId: string, formId: string) {
  const form = await env.DB.prepare(`SELECT access_key, allowed_domains FROM forms WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NULL`)
    .bind(formId, ownerId)
    .first<{ access_key: string; allowed_domains: string | null }>();
  if (!form) throw new AppError(404, "Form not found.");
  return form;
}

export async function formSites(env: Env, ownerId: string, formId: string, now = Date.now()): Promise<FormSitesData> {
  const form = await ownForm(env, ownerId, formId);
  const allowed = parseAllowedDomains(form.allowed_domains);
  const dashboard = hostOf(env.APP_ORIGIN);
  const { results } = await env.DB.prepare(
    `SELECT host, messages, turned_away, first_at, last_at, last_message_at, last_refusal, last_refusal_at, reviewed_at
       FROM form_sites WHERE form_id = ?1 ORDER BY last_at DESC, host LIMIT ?2`,
  )
    .bind(formId, MAX_SITES + MAX_REFUSED_SITES)
    .all<Row>();

  // The first real site is simply where the form lives. A later one is "new" until the owner reviews it or it ages.
  const live = results.filter((r) => r.messages > 0 && siteKind(r.host, dashboard) === "site");
  const first = live.reduce<Row | null>((a, r) => (!a || r.first_at < a.first_at ? r : a), null);

  const sites = results.map((r): FormSite => {
    const kind = siteKind(r.host, dashboard);
    const real = kind === "site";
    const listed = !!allowed && allowed.some((p) => hostMatches(r.host, p));
    const state: FormSite["state"] =
      real && allowed && !listed ? "blocked" : real && !allowed && r.messages > 0 && r !== first && !r.reviewed_at && r.first_at > now - NEW_SITE_DAYS * DAY_MS ? "new" : "ok";
    return {
      host: r.host,
      kind,
      state,
      messages: r.messages,
      turnedAway: r.turned_away,
      firstAt: r.first_at,
      lastAt: r.last_at,
      lastMessageAt: r.last_message_at,
      // Only while it is still the last thing that happened and still true: a fixed problem stops being shown.
      refusal: r.last_refusal && (r.last_refusal_at ?? 0) > (r.last_message_at ?? 0) && (r.last_refusal !== "domain" || state === "blocked") ? r.last_refusal : null,
      reviewed: r.reviewed_at !== null,
    };
  });
  return { sites, restricted: !!allowed };
}

/** "It's mine" / "Ignore": stop pointing at this site. Nothing about what the form accepts changes. */
export async function reviewSite(env: Env, ownerId: string, formId: string, host: string, now = Date.now()): Promise<FormSitesData> {
  await ownForm(env, ownerId, formId);
  const r = await env.DB.prepare(`UPDATE form_sites SET reviewed_at = ?3 WHERE form_id = ?1 AND host = ?2`).bind(formId, host, now).run();
  if (!r.meta.changes) throw new AppError(404, "That site is no longer in the list.");
  return formSites(env, ownerId, formId, now);
}

/**
 * Add a turned-away site to the form's allowed domains. Only for a form that already has a list: the first entry
 * would switch the limit on and turn every other site away, so that choice stays in Settings.
 */
export async function allowSite(env: Env, ownerId: string, formId: string, host: string, now = Date.now()): Promise<FormSitesData> {
  const form = await ownForm(env, ownerId, formId);
  const allowed = parseAllowedDomains(form.allowed_domains);
  if (!allowed) throw new AppError(409, "This form accepts every site. Add allowed domains in Settings to limit it.");
  const row = await env.DB.prepare(`SELECT 1 AS x FROM form_sites WHERE form_id = ?1 AND host = ?2`).bind(formId, host).first();
  if (!row) throw new AppError(404, "That site is no longer in the list.");
  if (!allowed.some((p) => hostMatches(host, p))) {
    if (allowed.length >= MAX_ALLOWED_DOMAINS) throw new AppError(400, `A form can have at most ${MAX_ALLOWED_DOMAINS} allowed domains. Remove one in Settings first.`);
    normDomains([host]); // a name Settings would refuse ("intranet") must not get in here: the next save there would fail
    // The old value in the WHERE: a change saved in Settings meanwhile is never overwritten.
    const r = await env.DB.prepare(`UPDATE forms SET allowed_domains = ?3, updated_at = ?4 WHERE id = ?1 AND owner_id = ?2 AND allowed_domains = ?5`)
      .bind(formId, ownerId, JSON.stringify([...allowed, host]), now, form.allowed_domains)
      .run();
    if (!r.meta.changes) throw new AppError(409, "The allowed domains changed meanwhile. Try again.");
    await invalidateForm(env, form.access_key);
  }
  return formSites(env, ownerId, formId, now);
}

const ADMIN_USERS = 200;

/** Site admin only (users.role = 'admin'): who signed up, and whether their forms are live on a website. */
export async function adminUsers(env: Env): Promise<{ users: AdminUser[]; total: number }> {
  const dashboard = hostOf(env.APP_ORIGIN);
  const shown = `(SELECT id FROM users WHERE deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT ?1)`;
  const [users, forms, sites, total] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(`SELECT id, name, email, plan, created_at FROM users WHERE deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT ?1`).bind(ADMIN_USERS),
    env.DB.prepare(
      `SELECT owner_id, COUNT(*) AS forms, SUM(submission_count) AS messages, MAX(last_submission_at) AS last_at
         FROM forms WHERE deleted_at IS NULL AND owner_id IN ${shown} GROUP BY owner_id`,
    ).bind(ADMIN_USERS),
    env.DB.prepare(
      `SELECT s.owner_id, s.host, SUM(s.messages) AS messages, SUM(s.turned_away) AS turned_away
         FROM form_sites s JOIN forms f ON f.id = s.form_id AND f.deleted_at IS NULL
        WHERE s.owner_id IN ${shown}
        GROUP BY s.owner_id, s.host ORDER BY messages DESC, s.host`,
    ).bind(ADMIN_USERS),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL`),
  ]);
  const formsOf = new Map(forms.results.map((f) => [String(f.owner_id), f]));
  const hostsOf = new Map<string, { live: string[]; refused: string[] }>();
  for (const s of sites.results) {
    if (siteKind(String(s.host), dashboard) !== "site") continue;
    const h = hostsOf.get(String(s.owner_id)) ?? { live: [], refused: [] };
    (Number(s.messages) > 0 ? h.live : h.refused).push(String(s.host));
    hostsOf.set(String(s.owner_id), h);
  }
  return {
    total: Number(total.results[0]?.n ?? 0),
    users: users.results.map((u) => {
      const f = formsOf.get(String(u.id));
      const h = hostsOf.get(String(u.id)) ?? { live: [], refused: [] };
      const messages = Number(f?.messages ?? 0);
      return {
        id: String(u.id),
        name: (u.name as string) || null,
        email: String(u.email),
        plan: (u.plan as string) ?? "free",
        createdAt: Date.parse(String(u.created_at)),
        forms: Number(f?.forms ?? 0),
        messages,
        lastMessageAt: (f?.last_at as number | null) ?? null,
        stage: h.live.length ? "live" : h.refused.length ? "refused" : messages > 0 ? "testing" : "none",
        sites: h.live.length ? h.live : h.refused,
      };
    }),
  };
}
