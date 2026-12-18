/** The daily check of form keys a site depends on (src/server/watch.ts) and the contact page's key. */
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/server/env";
import { deleteForm, setFormPaused } from "../../src/server/app/forms";
import { parseWatchList, runWatch, WATCH_HOUR_UTC } from "../../src/server/watch";
import { contactAccessKey, OWN_CONTACT_KEY, OWN_SITE_HOST } from "../../src/data/contactForm.mjs";
import { createD1, createKv, DAY, seedOwner } from "./helpers/d1";

const MORNING = Date.UTC(2026, 11, 18, WATCH_HOUR_UTC, 3);

function setup(extra: Partial<Env> = {}) {
  const { db, d1 } = createD1();
  const { kv } = createKv();
  seedOwner(db, { user: "usr_a", form: "frm_1", email: "owner@example.test" });
  seedOwner(db, { user: "usr_a", form: "frm_2" });
  db.prepare(`UPDATE forms SET name = 'Shop contact' WHERE id = 'frm_2'`).run();
  const keyOf = (form: string) => (db.prepare(`SELECT access_key FROM forms WHERE id = ?`).get(form) as { access_key: string }).access_key;
  const env = {
    DB: d1,
    CACHE: kv,
    ENVIRONMENT: "development",
    SECRET_KEY: "t",
    APP_NAME: "WebfreeForm",
    MAIL_FROM: "n@notify.example.test",
    APP_ORIGIN: "https://app.example.test",
    SITE_HOST: "self.example",
    ...extra,
  } as unknown as Env;
  const outbox = () => db.prepare(`SELECT to_email, subject, text_body FROM dev_outbox`).all() as { to_email: string; subject: string; text_body: string }[];
  return { db, env, keyOf, outbox };
}

describe("the contact page's key", () => {
  it("webfreeform.com has it built in; other sites need WFF_CONTACT_ACCESS_KEY", () => {
    expect(contactAccessKey({ siteHost: OWN_SITE_HOST })).toBe(OWN_CONTACT_KEY);
    expect(contactAccessKey({ siteHost: "" })).toBe(OWN_CONTACT_KEY); // unset host = the default install
    expect(contactAccessKey({ siteHost: "forms.example.org" })).toBeNull();
    expect(contactAccessKey({ siteHost: "forms.example.org", contactKey: " ABCDEF00-0000-4000-8000-000000000000 " })).toBe(
      "abcdef00-0000-4000-8000-000000000000",
    );
  });
});

describe("watch list", () => {
  it("parses keys with and without labels and reports entries that aren't keys", () => {
    const k = "00000000-0000-4000-8000-000000000001";
    const { keys, invalid } = parseWatchList(`Shop=${k.toUpperCase()}, 00000000-0000-4000-8000-000000000002\nbroken=xyz,,`);
    expect(keys).toEqual([
      { label: "Shop", key: k },
      { label: null, key: "00000000-0000-4000-8000-000000000002" },
    ]);
    expect(invalid).toEqual(["broken"]);
  });

  it("reports deleted and paused forms to WATCH_ALERT_TO once a day, after the morning hour", async () => {
    const t = setup();
    const env = { ...t.env, WATCH_FORM_KEYS: `Shop=${t.keyOf("frm_2")}, ${t.keyOf("frm_1")}`, WATCH_ALERT_TO: "ops@example.test" } as Env;
    await deleteForm(env, "usr_a", "frm_1", MORNING - 2 * DAY);
    await setFormPaused(env, "usr_a", "frm_2", true);

    expect(await runWatch(env, MORNING - 4 * 3_600_000)).toEqual({ checked: 0, problems: 0, emailed: 0 }); // 02:03 UTC: too early
    expect(await runWatch(env, MORNING)).toEqual({ checked: 2, problems: 2, emailed: 1 });
    expect(await runWatch(env, MORNING + 300_000)).toEqual({ checked: 0, problems: 0, emailed: 0 }); // same day: latched

    const [mail] = t.outbox();
    expect(mail).toMatchObject({ to_email: "ops@example.test", subject: "Daily check: 2 watched forms can't take messages" });
    expect(mail!.text_body).toContain("Shop (key");
    expect(mail!.text_body).toContain("paused");
    expect(mail!.text_body).toMatch(/deleted on 16 Dec 2026.*Restore it by 15 Jan 2027/);
  });

  it("without WATCH_ALERT_TO each owner hears about their own forms; healthy keys send nothing", async () => {
    const t = setup();
    const env = { ...t.env, WATCH_FORM_KEYS: `${t.keyOf("frm_1")},${t.keyOf("frm_2")}` } as Env;
    expect(await runWatch(env, MORNING, { force: true })).toEqual({ checked: 2, problems: 0, emailed: 0 });
    await deleteForm(env, "usr_a", "frm_2", MORNING - DAY);
    expect(await runWatch(env, MORNING, { force: true })).toMatchObject({ problems: 1, emailed: 1 });
    expect(t.outbox()[0]).toMatchObject({ to_email: "owner@example.test", subject: "Daily check: a watched form can't take messages" });
  });

  it("a key with no owner left to tell goes to the site's admins", async () => {
    const t = setup();
    seedOwner(t.db, { user: "usr_admin", form: "frm_admin", email: "admin@example.test" });
    t.db.prepare(`UPDATE users SET role = 'admin' WHERE id = 'usr_admin'`).run();
    const env = { ...t.env, WATCH_FORM_KEYS: "Old shop=00000000-0000-4000-8000-000000000009" } as Env;
    expect(await runWatch(env, MORNING, { force: true })).toMatchObject({ problems: 1, emailed: 1 });
    expect(t.outbox()[0]).toMatchObject({ to_email: "admin@example.test" });
    expect(t.outbox()[0]!.text_body).toContain("Old shop (key 00000000…): no form uses this access key");
  });

  it("tries the day's report again on the next cron when the mail service fails", async () => {
    const t = setup();
    let fail = true;
    const env = {
      ...t.env,
      ENVIRONMENT: "production",
      WATCH_ALERT_TO: "ops@example.test",
      WATCH_FORM_KEYS: t.keyOf("frm_1"),
      EMAIL: { send: async () => (fail ? Promise.reject(Object.assign(new Error("busy"), { code: "E_RATE_LIMIT_EXCEEDED" })) : { messageId: "m1" }) },
    } as unknown as Env;
    await setFormPaused(env, "usr_a", "frm_1", true);
    expect(await runWatch(env, MORNING)).toMatchObject({ problems: 1, emailed: 0 });
    fail = false;
    expect(await runWatch(env, MORNING + 300_000)).toMatchObject({ problems: 1, emailed: 1 }); // not latched yet
    expect(await runWatch(env, MORNING + 600_000)).toEqual({ checked: 0, problems: 0, emailed: 0 }); // now it is
  });

  it("does nothing when no key is watched", async () => {
    const t = setup();
    expect(await runWatch(t.env, MORNING, { force: true })).toEqual({ checked: 0, problems: 0, emailed: 0 });
  });
});
