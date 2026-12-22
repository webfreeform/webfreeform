/** Form settings that change more than the form's own row, and the rule for who may receive its emails. */
import { describe, expect, it } from "vitest";
import { getFormDetail, updateFormSettings } from "../../src/server/app/forms";
import { handleQueue } from "../../src/server/consumer";
import type { Env, Job } from "../../src/server/env";
import { resendVerification } from "../../src/server/recipients";
import { createD1, createKv, DAY, insertSubmission, seedOwner } from "./helpers/d1";

function setup(plan = "pro") {
  const { db, d1 } = createD1();
  const env = {
    DB: d1, CACHE: createKv().kv, JOBS: { send: async () => {}, sendBatch: async () => {} },
    ENVIRONMENT: "development", SECRET_KEY: "test-secret-key", APP_NAME: "WebfreeForm", MAIL_FROM: "notifications@notify.example.test",
  } as unknown as Env;
  const { user, form } = seedOwner(db, { plan, email: "owner@example.test" });
  const owner = { id: user, plan };
  const one = (sql: string) => db.prepare(sql).get() as Record<string, unknown>;
  const address = (id: string, email: string) => {
    db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, verified_at, created_at) VALUES (?, ?, ?, 1, 1)`).run(id, user, email);
    db.prepare(`INSERT INTO form_recipients (form_id, address_id, created_at, delivery) VALUES (?, ?, 1, 'to')`).run(form, id);
  };
  return { db, env, user, form, owner, one, address };
}

describe("allowed domains", () => {
  it("keeps *.example.com, which covers every subdomain, and still tidies pasted addresses", async () => {
    const t = setup();
    await updateFormSettings(t.env, t.owner, t.form, { allowedDomains: ["*.Example.com", "https://shop.example.org/contact"] });
    expect((await getFormDetail(t.env, t.user, t.form)).settings.allowedDomains).toEqual(["*.example.com", "shop.example.org"]);
  });
});

describe("retention", () => {
  const now = Date.now();
  const expiry = (t: ReturnType<typeof setup>) => (t.one(`SELECT expires_at AS e FROM submissions`) as { e: number }).e;

  it("a shorter period re-dates what is stored; saving something else leaves it alone", async () => {
    const t = setup();
    insertSubmission(t.db, { id: "sub_1", form: t.form, owner: t.user, createdAt: now, expiresAt: now + 365 * DAY });
    await updateFormSettings(t.env, t.owner, t.form, { name: "Renamed" });
    expect(expiry(t)).toBe(now + 365 * DAY);
    await updateFormSettings(t.env, t.owner, t.form, { retentionDays: 30 });
    expect(expiry(t)).toBe(now + 30 * DAY);
  });
});

describe("who gets a form's emails", () => {
  const notify = async (t: ReturnType<typeof setup>) => {
    insertSubmission(t.db, { id: "sub_1", form: t.form, owner: t.user, createdAt: Date.now(), expiresAt: null });
    const job: Job = { t: "notify", submissionId: "sub_1", formId: t.form, addressId: "adr_1", origin: "http://dev.test" };
    await handleQueue({ messages: [{ body: job, attempts: 1, ack() {}, retry() {} }] } as unknown as MessageBatch<Job>, t.env);
    return Number(t.one(`SELECT COUNT(*) AS n FROM dev_outbox`).n);
  };

  it.each([
    ["nothing is wrong", ``, 1],
    ["the form was deleted while the email waited", `UPDATE forms SET deleted_at = 1`, 0],
    ["the form was blocked while the email waited", `UPDATE forms SET status = 'blocked'`, 0],
    ["the account was blocked while the email waited", `UPDATE users SET status = 'blocked'`, 0],
    ["the address bounced while the email waited", `UPDATE recipient_addresses SET bounced_at = 1`, 0],
    ["the address unsubscribed while the email waited", `UPDATE recipient_addresses SET unsubscribed_at = 1`, 0],
  ])("%s", async (_name, change, sent) => {
    const t = setup();
    t.address("adr_1", "to@example.test");
    if (change) t.db.exec(change);
    expect(await notify(t)).toBe(sent);
  });

  it("a bounced address stays on its form, can't be added to another, and can be confirmed again", async () => {
    const t = setup();
    t.address("adr_1", "to@example.test");
    t.address("adr_2", "ok@example.test");
    seedOwner(t.db, { user: t.user, form: "frm_2" });
    t.db.exec(`UPDATE recipient_addresses SET bounced_at = 1 WHERE id = 'adr_1'`);
    await updateFormSettings(t.env, t.owner, t.form, { recipientIds: ["adr_1", "adr_2"] });
    expect((await getFormDetail(t.env, t.user, t.form)).recipients.map((r) => [r.id, r.status])).toEqual([["adr_2", "verified"], ["adr_1", "bounced"]]);
    await expect(updateFormSettings(t.env, t.owner, "frm_2", { recipientIds: ["adr_1"] })).rejects.toMatchObject({ status: 400 });
    await resendVerification(t.env, "http://app.test", { id: t.user, email: "owner@example.test" }, "adr_1");
    expect(t.one(`SELECT to_email FROM dev_outbox`)).toEqual({ to_email: "to@example.test" });
  });
});
