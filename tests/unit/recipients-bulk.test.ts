import { describe, expect, it } from "vitest";
import type { Env } from "../../src/server/env";
import { loadForm } from "../../src/server/forms";
import { routingRecipients } from "../../src/server/notifications/rules";
import { bulkSetEmailForms, emailFormUsage } from "../../src/server/recipients";
import { createD1, createKv, seedOwner } from "./helpers/d1";

function setup(plan = "free") {
  const { db, d1 } = createD1();
  const { kv } = createKv();
  const env = { DB: d1, CACHE: kv, ENVIRONMENT: "development", SECRET_KEY: "t", APP_NAME: "WebfreeForm", MAIL_FROM: "n@x.test" } as unknown as Env;
  seedOwner(db, { user: "usr_a", form: "frm_1", plan });
  for (const f of ["frm_2", "frm_3"]) seedOwner(db, { user: "usr_a", form: f, plan });
  const addr = (id: string, email: string, verified = true, owner = "usr_a") =>
    db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, verified_at, created_at) VALUES (?, ?, ?, ?, 0)`).run(id, owner, email, verified ? 1 : null);
  const link = (form: string, address: string, delivery = "to") =>
    db.prepare(`INSERT INTO form_recipients (form_id, address_id, created_at, delivery) VALUES (?, ?, 0, ?)`).run(form, address, delivery);
  const on = (address: string) =>
    (db.prepare(`SELECT form_id FROM form_recipients WHERE address_id = ? ORDER BY form_id`).all(address) as { form_id: string }[]).map((r) => r.form_id);
  // Every form starts with the account email as its one To recipient, as after sign-up.
  addr("adr_main", "usr_a@example.test");
  for (const f of ["frm_1", "frm_2", "frm_3"]) link(f, "adr_main");
  addr("adr_new", "team@example.test");
  return { db, env, addr, link, on, owner: { id: "usr_a", plan } };
}

describe("bulk linked email ↔ forms", () => {
  it("lists every live form with whether the email receives it", async () => {
    const t = setup();
    t.link("frm_2", "adr_new", "cc");
    const res = await emailFormUsage(t.env, t.owner, "adr_new");
    expect(res.recipientsPerForm).toBe(2);
    expect(res.forms.map((f) => [f.id, f.linked, f.delivery, f.recipientCount])).toEqual(
      expect.arrayContaining([
        ["frm_1", false, null, 1],
        ["frm_2", true, "cc", 2],
        ["frm_3", false, null, 1],
      ]),
    );
  });

  it("adds one email to every form at once", async () => {
    const t = setup();
    const res = await bulkSetEmailForms(t.env, t.owner, "adr_new", { add: ["frm_1", "frm_2", "frm_3"] });
    expect(res.added.sort()).toEqual(["frm_1", "frm_2", "frm_3"]);
    expect(res.skipped).toEqual([]);
    expect(t.on("adr_new")).toEqual(["frm_1", "frm_2", "frm_3"]);
  });

  it("removes one email from many forms at once", async () => {
    const t = setup();
    await bulkSetEmailForms(t.env, t.owner, "adr_new", { add: ["frm_1", "frm_2", "frm_3"] });
    const res = await bulkSetEmailForms(t.env, t.owner, "adr_new", { remove: ["frm_1", "frm_3"] });
    expect(res.removed.sort()).toEqual(["frm_1", "frm_3"]);
    expect(t.on("adr_new")).toEqual(["frm_2"]);
  });

  it("skips forms already at the plan's recipient limit and says so", async () => {
    const t = setup(); // Free: 2 per form
    t.addr("adr_x", "x@example.test");
    t.link("frm_2", "adr_x");
    const res = await bulkSetEmailForms(t.env, t.owner, "adr_new", { add: ["frm_1", "frm_2"] });
    expect(res.added).toEqual(["frm_1"]);
    expect(res.skipped).toEqual([{ id: "frm_2", name: expect.any(String), reason: "limit" }]);
    expect(t.on("adr_new")).toEqual(["frm_1"]);
  });

  it("never leaves a form without a To recipient", async () => {
    const t = setup();
    // frm_1: adr_new is the only To (main is CC). frm_2: main is still To after removal.
    t.db.prepare(`UPDATE form_recipients SET delivery = 'cc' WHERE form_id = 'frm_1' AND address_id = 'adr_main'`).run();
    t.link("frm_1", "adr_new");
    t.link("frm_2", "adr_new");
    const res = await bulkSetEmailForms(t.env, t.owner, "adr_main", { remove: ["frm_1", "frm_2", "frm_3"] });
    // frm_1: main was CC, adr_new is To → fine. frm_2: adr_new is To → fine. frm_3: main is the only recipient.
    expect(res.removed.sort()).toEqual(["frm_1", "frm_2"]);
    expect(res.skipped).toEqual([{ id: "frm_3", name: expect.any(String), reason: "last_recipient" }]);
    const res2 = await bulkSetEmailForms(t.env, t.owner, "adr_new", { remove: ["frm_1"] });
    expect(res2.skipped).toEqual([{ id: "frm_1", name: expect.any(String), reason: "last_recipient" }]);
  });

  it("refuses to add an unverified email", async () => {
    const t = setup();
    t.addr("adr_pending", "p@example.test", false);
    await expect(bulkSetEmailForms(t.env, t.owner, "adr_pending", { add: ["frm_1"] })).rejects.toMatchObject({ status: 400 });
    expect(t.on("adr_pending")).toEqual([]);
  });

  it("cannot touch another account's forms or emails", async () => {
    const t = setup();
    seedOwner(t.db, { user: "usr_b", form: "frm_b" });
    t.addr("adr_b", "b@example.test", true, "usr_b");
    const res = await bulkSetEmailForms(t.env, t.owner, "adr_new", { add: ["frm_b"] });
    expect(res.added).toEqual([]);
    expect(res.skipped).toEqual([{ id: "frm_b", name: null, reason: "not_found" }]);
    await expect(bulkSetEmailForms(t.env, t.owner, "adr_b", { add: ["frm_1"] })).rejects.toMatchObject({ status: 404 });
    await expect(emailFormUsage(t.env, t.owner, "adr_b")).rejects.toMatchObject({ status: 404 });
  });

  it("applies to the next submission, even while /submit still has the form cached", async () => {
    const t = setup();
    const { access_key } = t.db.prepare(`SELECT access_key FROM forms WHERE id = 'frm_1'`).get() as { access_key: string };
    await loadForm(t.env, access_key); // fills the snapshot
    await bulkSetEmailForms(t.env, t.owner, "adr_new", { add: ["frm_1"] });
    expect((await routingRecipients(t.env, "frm_1")).map((r) => r.email).sort()).toEqual(["team@example.test", "usr_a@example.test"]);
  });

  it("rejects a form in both lists", async () => {
    const t = setup();
    await expect(bulkSetEmailForms(t.env, t.owner, "adr_new", { add: ["frm_1"], remove: ["frm_1"] })).rejects.toMatchObject({ status: 400 });
  });
});
