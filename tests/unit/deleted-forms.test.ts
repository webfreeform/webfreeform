/**
 * Keys that stop working must never fail silently (owner incident, 13 to 18 Dec 2026). A deleted form answers
 * with its own message, can be restored with the same key for 30 days, tells its owner when a site still uses
 * it, and leaves a hash behind after the purge so the answer stays "deleted" rather than "invalid".
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/server/env";
import { deleteForm, formUsage, listDeletedForms, restoreForm } from "../../src/server/app/forms";
import { FINAL_NOTICE_DAYS, MAX_HIT_EMAILS, keyError, ownSitePage, recordDeletedFormHit, sendFinalNotices, sendingPage } from "../../src/server/deletedForms";
import { lookupKey, normalizeAccessKey } from "../../src/server/forms";
import { purgeDeletedData } from "../../src/server/purge";
import { handleSubmit } from "../../src/server/submit";
import { newId } from "../../src/server/ids";
import { createD1, createKv, DAY, insertSubmission, seedOwner } from "./helpers/d1";

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);

function setup() {
  const { db, d1 } = createD1();
  const { kv, store } = createKv();
  const env = {
    DB: d1,
    CACHE: kv,
    ENVIRONMENT: "development",
    SECRET_KEY: "test-secret-key",
    APP_NAME: "WebfreeForm",
    MAIL_FROM: "notifications@notify.example.test",
    APP_ORIGIN: "https://app.example.test",
  } as unknown as Env;
  seedOwner(db, { user: "usr_a", form: "frm_1", email: "owner@example.test" });
  db.prepare(`UPDATE forms SET name = 'Contact', website = 'https://site.example' WHERE id = 'frm_1'`).run();
  db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, verified_at, created_at) VALUES ('adr_a', 'usr_a', 'owner@example.test', 1, 0)`).run();
  db.prepare(`INSERT INTO form_recipients (form_id, address_id, created_at) VALUES ('frm_1', 'adr_a', 0)`).run();
  const keyOf = (form: string) => (db.prepare(`SELECT access_key FROM forms WHERE id = ?`).get(form) as { access_key: string }).access_key;
  const outbox = () => db.prepare(`SELECT to_email, subject, text_body FROM dev_outbox ORDER BY created_at, id`).all() as { to_email: string; subject: string; text_body: string }[];
  const hits = (form = "frm_1") => db.prepare(`SELECT * FROM deleted_form_hits WHERE form_id = ?`).get(form) as Record<string, unknown> | undefined;
  const owner = { id: "usr_a", plan: "free" };
  return { db, env, store, keyOf, outbox, hits, owner };
}

describe("access key lookup", () => {
  it("normalizes pasted keys: trimmed and lower case; anything else is not a key", () => {
    expect(normalizeAccessKey("  D2140F5C-B7CC-4A99-AD41-A1266B6A20FB ")).toBe("d2140f5c-b7cc-4a99-ad41-a1266b6a20fb");
    expect(normalizeAccessKey("d2140f5c-b7cc-4a99-ad41")).toBeNull();
    expect(normalizeAccessKey("")).toBeNull();
    expect(normalizeAccessKey(undefined)).toBeNull();
  });

  it("tells a live form, a deleted one, a deleted account and an unknown key apart", async () => {
    const t = setup();
    const key = t.keyOf("frm_1");
    expect((await lookupKey(t.env, key, NOW)).kind).toBe("live");

    await deleteForm(t.env, "usr_a", "frm_1", NOW - DAY);
    expect(await lookupKey(t.env, key, NOW)).toMatchObject({ kind: "deleted", formId: "frm_1", ownerId: "usr_a", name: "Contact", deletedAt: NOW - DAY });

    t.db.prepare(`UPDATE users SET deleted_at = ? WHERE id = 'usr_a'`).run(NOW);
    t.store.clear();
    expect((await lookupKey(t.env, key, NOW)).kind).toBe("account_deleted");

    expect((await lookupKey(t.env, "00000000-0000-4000-8000-000000000000", NOW)).kind).toBe("unknown");
  });

  it("caches the deleted answer without a v field, so an older Worker treats it as a miss, never as a form", async () => {
    const t = setup();
    const key = t.keyOf("frm_1");
    await deleteForm(t.env, "usr_a", "frm_1", NOW - DAY);
    await lookupKey(t.env, key, NOW);
    const cached = JSON.parse(t.store.get(`key:${key}`)!);
    expect(cached).toMatchObject({ g: "deleted", formId: "frm_1" });
    expect(cached.v).toBeUndefined();
    // Second read comes from KV, even if D1 changed meanwhile.
    t.db.prepare(`UPDATE forms SET deleted_at = NULL WHERE id = 'frm_1'`).run();
    expect((await lookupKey(t.env, key, NOW)).kind).toBe("deleted");
  });

  it("caches an unknown key as its own entry, and reads a \"0\" left by an older Worker as a miss", async () => {
    const t = setup();
    const unknown = "00000000-0000-4000-8000-000000000000";
    await lookupKey(t.env, unknown, NOW);
    expect(JSON.parse(t.store.get(`key:${unknown}`)!)).toEqual({ g: "unknown" });
    // An older Worker's query skips deleted forms, so during a deploy it can cache "0" for a deleted form's key.
    const key = t.keyOf("frm_1");
    await deleteForm(t.env, "usr_a", "frm_1", NOW - DAY);
    t.store.set(`key:${key}`, "0");
    expect((await lookupKey(t.env, key, NOW)).kind).toBe("deleted");
  });

  it("a deleted form past the 30 days reads as deleted for good, even before the purge ran", async () => {
    const t = setup();
    await deleteForm(t.env, "usr_a", "frm_1", NOW - 31 * DAY);
    expect((await lookupKey(t.env, t.keyOf("frm_1"), NOW)).kind).toBe("purged");
  });
});

describe("/submit with a key that has no live form", () => {
  function app(env: Env) {
    const a = new Hono<{ Bindings: Env }>();
    a.post("/submit", handleSubmit);
    return (body: Record<string, string>, headers: Record<string, string> = {}) =>
      a.request(
        "https://api.example.test/submit",
        { method: "POST", body: new URLSearchParams(body).toString(), headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", ...headers } },
        env,
      );
  }

  it("a deleted form gets 410 with code form_deleted, and the hit is counted with the sending page", async () => {
    const t = setup();
    const key = t.keyOf("frm_1");
    await deleteForm(t.env, "usr_a", "frm_1", Date.now() - DAY);
    const post = app(t.env);
    const res = await post({ access_key: key.toUpperCase(), name: "Ada", message: "Hello" }, { referer: "https://site.example/contact?utm=x", origin: "https://site.example" });
    expect(res.status).toBe(410);
    const body = (await res.json()) as { success: boolean; code: string; message: string };
    expect(body).toMatchObject({ success: false, code: "form_deleted" });
    expect(body.message).toContain("This form was deleted");
    await new Promise((r) => setTimeout(r, 10)); // the hit is recorded after the response
    expect(t.hits()).toMatchObject({ hits: 1, last_from: "https://site.example/contact", emails_sent: 1 });
    expect(t.outbox()).toHaveLength(1);
    expect(t.outbox()[0]).toMatchObject({ to_email: "owner@example.test", subject: 'Your deleted form "Contact" is still getting messages' });
  });

  it("a bot that fills the honeypot is not counted", async () => {
    const t = setup();
    await deleteForm(t.env, "usr_a", "frm_1", Date.now() - DAY);
    const res = await app(t.env)({ access_key: t.keyOf("frm_1"), botcheck: "on", message: "spam" });
    expect(res.status).toBe(410);
    await new Promise((r) => setTimeout(r, 10));
    expect(t.hits()).toBeUndefined();
  });

  it("an unknown key keeps 400 and says no form uses it; a malformed one keeps the old message", async () => {
    const t = setup();
    const post = app(t.env);
    const unknown = await post({ access_key: "00000000-0000-4000-8000-000000000000", message: "x" });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ code: "unknown_key", message: expect.stringContaining("No form uses this key") });
    const bad = await post({ access_key: "not-a-key", message: "x" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ success: false, code: "invalid_key", message: "Invalid access key. Copy it again from your dashboard." });
  });

  it("every key error tells the visitor the message was not sent", () => {
    for (const kind of ["deleted", "account_deleted", "purged"] as const) {
      const e = keyError(kind === "deleted" ? { kind, formId: "f", ownerId: "o", name: "n", deletedAt: 0 } : { kind });
      expect(e.status).toBe(410);
      expect(e.message).toContain("not sent");
    }
  });

  it("a form whose account is being deleted answers like a deleted form, so visitors don't learn about the account", () => {
    expect(keyError({ kind: "account_deleted" })).toEqual(keyError({ kind: "deleted", formId: "f", ownerId: "o", name: "n", deletedAt: 0 }));
  });
});

describe("the page a hit came from", () => {
  it("keeps origin and path, drops query, fragment and odd schemes", () => {
    expect(sendingPage("https://site.example/contact?email=a@b.c#top", null)).toBe("https://site.example/contact");
    expect(sendingPage(null, "https://site.example")).toBe("https://site.example");
    expect(sendingPage("javascript:alert(1)", "https://x.example")).toBe("https://x.example");
    expect(sendingPage("not a url", null)).toBeNull();
  });

  it("counts only the form's own sites: its allowed domains and its website", () => {
    const form = { allowed_domains: '["*.shop.example"]', website: "https://www.site.example/" };
    expect(ownSitePage("https://shop.example/buy", form)).toBe("https://shop.example/buy");
    expect(ownSitePage("https://eu.shop.example/buy", form)).toBe("https://eu.shop.example/buy");
    expect(ownSitePage("https://site.example/contact", form)).toBe("https://site.example/contact");
    expect(ownSitePage("https://www.site.example/contact", form)).toBe("https://www.site.example/contact");
    expect(ownSitePage("https://site.example.evil.test/login", form)).toBeNull();
    expect(ownSitePage("https://other.example/", { allowed_domains: null, website: null })).toBeNull();
    expect(ownSitePage(null, form)).toBeNull();
  });
});

describe("telling the owner a deleted form is still used", () => {
  it("emails at most once a day and at most MAX_HIT_EMAILS times per deletion, while counting every hit", async () => {
    const t = setup();
    await deleteForm(t.env, "usr_a", "frm_1", NOW - 2 * DAY);
    const hit = { kind: "deleted" as const, formId: "frm_1", ownerId: "usr_a", name: "Contact", deletedAt: NOW - 2 * DAY };
    expect(await recordDeletedFormHit(t.env, hit, "https://site.example/contact", NOW)).toEqual({ emailed: true });
    expect(await recordDeletedFormHit(t.env, hit, null, NOW + 60_000)).toEqual({ emailed: false }); // same day
    for (let d = 1; d <= 5; d++) await recordDeletedFormHit(t.env, hit, null, NOW + d * DAY + 1);
    expect(t.outbox()).toHaveLength(MAX_HIT_EMAILS);
    expect(t.hits()).toMatchObject({ hits: 7, emails_sent: MAX_HIT_EMAILS, last_from: "https://site.example/contact" });
    // Exactly one of them (the third) says it is the last. The dev outbox can't order mails sent in the same millisecond.
    expect(t.outbox().filter((m) => m.text_body.includes("This is the last email about this form"))).toHaveLength(1);
    expect(t.outbox()[0]!.text_body).toContain("https://app.example.test/forms#recently-deleted");
  });

  it("quotes only the form's own site, without the scheme, so a forged Referer can't put a link in our email", async () => {
    const t = setup();
    await deleteForm(t.env, "usr_a", "frm_1", NOW - DAY);
    const hit = { kind: "deleted" as const, formId: "frm_1", ownerId: "usr_a", name: "Contact", deletedAt: NOW - DAY };
    await recordDeletedFormHit(t.env, hit, "https://webfreeform-support.example/restore-login", NOW);
    expect(t.hits()).toMatchObject({ hits: 1, last_from: null });
    expect(t.outbox()).toHaveLength(1);
    expect(t.outbox()[0]!.text_body).not.toContain("webfreeform-support");
    await recordDeletedFormHit(t.env, hit, "https://www.site.example/contact", NOW + DAY + 1);
    expect(t.hits()).toMatchObject({ hits: 2, last_from: "https://www.site.example/contact" });
    const second = t.outbox().find((m) => m.text_body.includes("www.site.example/contact"));
    expect(second!.text_body).toContain("(www.site.example/contact)");
    expect(second!.text_body).not.toContain("https://www.site.example");
  });

  it("gives the claim back after a passing mail failure, and keeps it for an address that can never receive mail", async () => {
    const t = setup();
    await deleteForm(t.env, "usr_a", "frm_1", NOW - DAY);
    const hit = { kind: "deleted" as const, formId: "frm_1", ownerId: "usr_a", name: "Contact", deletedAt: NOW - DAY };
    const failing = (code: string) =>
      ({ ...t.env, ENVIRONMENT: "production", EMAIL: { send: async () => Promise.reject(Object.assign(new Error("refused"), { code })) } }) as unknown as Env;
    expect(await recordDeletedFormHit(failing("E_RATE_LIMIT_EXCEEDED"), hit, null, NOW)).toEqual({ emailed: false });
    expect(t.hits()).toMatchObject({ hits: 1, emails_sent: 0, last_email_at: null });
    expect(await recordDeletedFormHit(failing("E_RECIPIENT_SUPPRESSED"), hit, null, NOW + 1)).toEqual({ emailed: false });
    expect(t.hits()).toMatchObject({ hits: 2, emails_sent: 1, last_email_at: NOW + 1 });
  });

  it("writes nothing for a form that was restored in the meantime", async () => {
    const t = setup();
    const hit = { kind: "deleted" as const, formId: "frm_1", ownerId: "usr_a", name: "Contact", deletedAt: NOW - DAY };
    await recordDeletedFormHit(t.env, hit, null, NOW); // frm_1 is live
    expect(t.hits()).toBeUndefined();
    expect(t.outbox()).toHaveLength(0);
  });

  it("a new delete starts with a clean slate", async () => {
    const t = setup();
    await deleteForm(t.env, "usr_a", "frm_1", NOW - DAY);
    const hit = { kind: "deleted" as const, formId: "frm_1", ownerId: "usr_a", name: "Contact", deletedAt: NOW - DAY };
    await recordDeletedFormHit(t.env, hit, null, NOW);
    await restoreForm(t.env, t.owner, "frm_1", NOW);
    expect(t.hits()).toBeUndefined();
    await deleteForm(t.env, "usr_a", "frm_1", NOW + 1);
    expect(t.hits()).toBeUndefined();
  });
});

describe("restoring a deleted form", () => {
  it("brings the form back with the same key, and /submit sees it at once", async () => {
    const t = setup();
    const key = t.keyOf("frm_1");
    await deleteForm(t.env, "usr_a", "frm_1", NOW - 5 * DAY);
    expect((await lookupKey(t.env, key, NOW)).kind).toBe("deleted"); // cached
    const res = await restoreForm(t.env, t.owner, "frm_1", NOW);
    expect(res).toEqual({ id: "frm_1", name: "Contact", accessKey: key, renamed: false, deliverableRecipients: 1 });
    expect((await lookupKey(t.env, key, NOW)).kind).toBe("live");
    expect(await listDeletedForms(t.env, "usr_a", NOW)).toEqual([]);
  });

  it("renames it when a newer form took the name", async () => {
    const t = setup();
    await deleteForm(t.env, "usr_a", "frm_1", NOW - DAY);
    seedOwner(t.db, { user: "usr_a", form: "frm_2" });
    t.db.prepare(`UPDATE forms SET name = 'Contact' WHERE id = 'frm_2'`).run();
    const res = await restoreForm(t.env, t.owner, "frm_1", NOW);
    expect(res).toMatchObject({ name: "Contact (restored)", renamed: true });
  });

  it("refuses after 30 days, and another account can't restore it", async () => {
    const t = setup();
    await deleteForm(t.env, "usr_a", "frm_1", NOW - 31 * DAY);
    await expect(restoreForm(t.env, t.owner, "frm_1", NOW)).rejects.toMatchObject({ status: 410 });
    seedOwner(t.db, { user: "usr_b", form: "frm_b" });
    t.db.prepare(`UPDATE forms SET deleted_at = ? WHERE id = 'frm_1'`).run(NOW - DAY);
    await expect(restoreForm(t.env, { id: "usr_b", plan: "free" }, "frm_1", NOW)).rejects.toMatchObject({ status: 404 });
  });

  it("checks the plan's form limit", async () => {
    const t = setup();
    t.db.prepare(`UPDATE plans SET max_forms = 2 WHERE id = 'free'`).run();
    await deleteForm(t.env, "usr_a", "frm_1", NOW - DAY);
    seedOwner(t.db, { user: "usr_a", form: "frm_2" });
    expect(await restoreForm(t.env, t.owner, "frm_1", NOW)).toMatchObject({ id: "frm_1" }); // 1 live form + this one = 2
    await deleteForm(t.env, "usr_a", "frm_1", NOW);
    seedOwner(t.db, { user: "usr_a", form: "frm_3" });
    await expect(restoreForm(t.env, t.owner, "frm_1", NOW + 1)).rejects.toMatchObject({ status: 403 });
    expect(t.db.prepare(`SELECT deleted_at FROM forms WHERE id = 'frm_1'`).get()).toEqual({ deleted_at: NOW });
  });

  it("says when nobody would get the restored form's emails", async () => {
    const t = setup();
    await deleteForm(t.env, "usr_a", "frm_1", NOW - DAY);
    t.db.prepare(`DELETE FROM form_recipients WHERE form_id = 'frm_1'`).run();
    expect((await restoreForm(t.env, t.owner, "frm_1", NOW)).deliverableRecipients).toBe(0);
  });

  it("restoring a live form changes nothing", async () => {
    const t = setup();
    expect(await restoreForm(t.env, t.owner, "frm_1", NOW)).toMatchObject({ id: "frm_1", renamed: false });
  });

  it("lists only forms inside the grace period, newest first, with what sites sent since", async () => {
    const t = setup();
    seedOwner(t.db, { user: "usr_a", form: "frm_old" });
    seedOwner(t.db, { user: "usr_a", form: "frm_new" });
    await deleteForm(t.env, "usr_a", "frm_old", NOW - 31 * DAY);
    await deleteForm(t.env, "usr_a", "frm_1", NOW - 3 * DAY);
    await deleteForm(t.env, "usr_a", "frm_new", NOW - DAY);
    await recordDeletedFormHit(t.env, { kind: "deleted", formId: "frm_1", ownerId: "usr_a", name: "Contact", deletedAt: NOW - 3 * DAY }, "https://site.example/contact", NOW);
    const list = await listDeletedForms(t.env, "usr_a", NOW);
    expect(list.map((f) => f.id)).toEqual(["frm_new", "frm_1"]);
    expect(list[1]).toMatchObject({ restoreUntil: NOW - 3 * DAY + 30 * DAY, missed: { count: 1, lastAt: NOW, from: "https://site.example/contact" } });
    expect(list[0]!.missed).toBeNull();
  });
});

describe("usage shown before a delete", () => {
  it("counts clean submissions of the last 30 days and where they came from", async () => {
    const t = setup();
    const now = Date.now();
    const add = (ms: number, _n: number, opts: { spam?: boolean; site?: string } = {}) => {
      const id = newId("sub", ms); // time-ordered, like real submissions
      insertSubmission(t.db, { id, form: "frm_1", owner: "usr_a", createdAt: ms, spam: opts.spam, expiresAt: null });
      if (opts.site) t.db.prepare(`UPDATE submissions SET site_url = ? WHERE id = ?`).run(opts.site, id);
    };
    add(now - 2 * DAY, 1, { site: "https://site.example" });
    add(now - DAY, 2, { site: "https://site.example" });
    add(now - DAY, 3, { site: "https://other.example/form" });
    add(now - DAY, 4, { spam: true, site: "https://spam.example" });
    add(now - 40 * DAY, 5, { site: "https://old.example" });
    const u = await formUsage(t.env, "usr_a", "frm_1", now);
    expect(u.last30Days).toBe(3);
    expect(u.lastSubmissionAt).toBe(now - DAY);
    expect(u.sources).toEqual([
      { url: "https://site.example", count: 2 },
      { url: "https://other.example/form", count: 1 },
    ]);
    expect(u.stored).toBe(5);
    expect(u.website).toBe("https://site.example");
  });
});

describe("after the grace period", () => {
  it("the purge keeps only a hash of the key, so the answer stays 'deleted for good'", async () => {
    const t = setup();
    const key = t.keyOf("frm_1");
    await deleteForm(t.env, "usr_a", "frm_1", NOW - 31 * DAY);
    await recordDeletedFormHit(t.env, { kind: "deleted", formId: "frm_1", ownerId: "usr_a", name: "Contact", deletedAt: NOW - 31 * DAY }, null, NOW - 30 * DAY);
    const r = await purgeDeletedData(t.env, NOW);
    expect(r.forms).toBe(1);
    expect(t.db.prepare(`SELECT COUNT(*) AS n FROM forms WHERE id = 'frm_1'`).get()).toEqual({ n: 0 });
    expect(t.hits()).toBeUndefined();
    const tomb = t.db.prepare(`SELECT key_hash FROM purged_keys`).all() as { key_hash: string }[];
    expect(tomb).toHaveLength(1);
    expect(tomb[0]!.key_hash).not.toContain(key.slice(0, 8));
    t.store.clear();
    expect((await lookupKey(t.env, key, NOW)).kind).toBe("purged");
  });

  it("sends one final notice a few days before the purge when a site used the form in its last week", async () => {
    const t = setup();
    const deletedAt = NOW - (30 - FINAL_NOTICE_DAYS) * DAY - 60_000;
    await deleteForm(t.env, "usr_a", "frm_1", deletedAt);
    await recordDeletedFormHit(t.env, { kind: "deleted", formId: "frm_1", ownerId: "usr_a", name: "Contact", deletedAt }, "https://site.example/contact", NOW - 2 * DAY);
    expect(await sendFinalNotices(t.env, NOW)).toEqual({ sent: 1 });
    expect(await sendFinalNotices(t.env, NOW + 60_000)).toEqual({ sent: 0 });
    const finals = t.outbox().filter((m) => m.subject.includes("will be deleted for good on"));
    expect(finals).toHaveLength(1);
    expect(finals[0]!.subject).toMatch(/^"Contact" will be deleted for good on \d+ \w{3} \d{4}$/);
  });

  it("retries a final notice after a passing failure, but not to an address that can never receive mail", async () => {
    const t = setup();
    const deletedAt = NOW - (30 - FINAL_NOTICE_DAYS) * DAY - 60_000;
    await deleteForm(t.env, "usr_a", "frm_1", deletedAt);
    await recordDeletedFormHit(t.env, { kind: "deleted", formId: "frm_1", ownerId: "usr_a", name: "Contact", deletedAt }, null, NOW - 2 * DAY);
    let calls = 0;
    const failing = (code: string) =>
      ({
        ...t.env,
        ENVIRONMENT: "production",
        EMAIL: { send: async () => (calls++, Promise.reject(Object.assign(new Error("refused"), { code }))) },
      }) as unknown as Env;
    expect(await sendFinalNotices(failing("E_INTERNAL_SERVER_ERROR"), NOW)).toEqual({ sent: 0 });
    expect(t.hits()).toMatchObject({ final_notice_at: null });
    expect(await sendFinalNotices(failing("E_RECIPIENT_SUPPRESSED"), NOW + 300_000)).toEqual({ sent: 0 });
    expect(t.hits()).toMatchObject({ final_notice_at: NOW + 300_000 });
    expect(await sendFinalNotices(failing("E_RECIPIENT_SUPPRESSED"), NOW + 600_000)).toEqual({ sent: 0 });
    expect(calls).toBe(2);
  });

  it("sends no final notice when no site used the form in its last week", async () => {
    const t = setup();
    const deletedAt = NOW - (30 - FINAL_NOTICE_DAYS) * DAY - 60_000;
    await deleteForm(t.env, "usr_a", "frm_1", deletedAt);
    await recordDeletedFormHit(t.env, { kind: "deleted", formId: "frm_1", ownerId: "usr_a", name: "Contact", deletedAt }, null, NOW - 9 * DAY);
    expect(await sendFinalNotices(t.env, NOW)).toEqual({ sent: 0 });
  });
});
