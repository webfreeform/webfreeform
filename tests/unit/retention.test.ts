import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { markSpam } from "../../src/server/app/submissions";
import type { Env } from "../../src/server/env";
import { expiresAtForForm, purgeExpiredBatch, purgeExpiredSubmissions } from "../../src/server/retention";
import { createD1, createKv, DAY, insertSubmission, seedOwner } from "./helpers/d1";

function setup() {
  const { db, d1 } = createD1();
  const { kv } = createKv();
  const env = { DB: d1, CACHE: kv, ENVIRONMENT: "test", SECRET_KEY: "test-secret", APP_NAME: "WebfreeForm" } as unknown as Env;
  return { db, env };
}

const expiry = (db: ReturnType<typeof setup>["db"], form: string, createdAt: number, spam: 0 | 1) =>
  (db.prepare(`SELECT ${expiresAtForForm("?1", "?2", "?3")} AS e`).get(form, createdAt, spam) as { e: number | null }).e;

const count = (db: ReturnType<typeof setup>["db"], sql: string, ...p: (string | number)[]) =>
  Number((db.prepare(sql).get(...p) as { n: number }).n);

describe("expires_at at ingest", () => {
  it("uses the plan defaults: Free 30 days, spam 7 days", () => {
    const { db } = setup();
    const { form } = seedOwner(db);
    expect(expiry(db, form, 1000, 0)).toBe(1000 + 30 * DAY);
    expect(expiry(db, form, 1000, 1)).toBe(1000 + 7 * DAY);
  });
  it("prefers the form's retention_days; spam never outlives clean rows", () => {
    const { db } = setup();
    seedOwner(db, { user: "usr_a", form: "frm_long", plan: "pro", retentionDays: 90 });
    seedOwner(db, { user: "usr_b", form: "frm_short", plan: "pro", retentionDays: 7 });
    expect(expiry(db, "frm_long", 0, 0)).toBe(90 * DAY);
    expect(expiry(db, "frm_long", 0, 1)).toBe(30 * DAY);
    // Pro spam retention is 30 days, but the form keeps everything for only 7.
    expect(expiry(db, "frm_short", 0, 1)).toBe(7 * DAY);
  });
  it("caps a form's retention at its plan's default (Free 30 days, Pro 1 year)", () => {
    const { db } = setup();
    seedOwner(db, { user: "usr_a", form: "frm_free", retentionDays: 1095 });
    seedOwner(db, { user: "usr_b", form: "frm_pro", plan: "pro", retentionDays: 1095 });
    seedOwner(db, { user: "usr_c", form: "frm_week", retentionDays: 7 });
    expect(expiry(db, "frm_free", 0, 0)).toBe(30 * DAY);
    expect(expiry(db, "frm_pro", 0, 0)).toBe(365 * DAY);
    expect(expiry(db, "frm_week", 0, 0)).toBe(7 * DAY);
  });
  it("keeps forever when the plan default is NULL and the form sets none", () => {
    const { db } = setup();
    db.exec(`INSERT INTO plans (id, name, monthly_submissions, recipients_per_form, default_retention_days, created_at)
             VALUES ('forever', 'Forever', NULL, 5, NULL, 0)`);
    seedOwner(db, { plan: "forever" });
    expect(expiry(db, "frm_1", 0, 0)).toBeNull();
    expect(expiry(db, "frm_1", 0, 1)).toBe(30 * DAY); // spam_retention_days default 30
  });
  it("falls back to Free values when the owner's plan row is missing", () => {
    const { db } = setup();
    seedOwner(db, { plan: "gone" });
    expect(expiry(db, "frm_1", 0, 0)).toBe(30 * DAY);
    expect(expiry(db, "frm_1", 0, 1)).toBe(7 * DAY);
  });
});

describe("retention purge", () => {
  const now = 100 * DAY;

  it("deletes only expired rows, takes them off the badges, and is idempotent", async () => {
    const { db, env } = setup();
    const { user, form } = seedOwner(db);
    insertSubmission(db, { id: "sub_old", form, owner: user, createdAt: now - 40 * DAY, expiresAt: now - 10 * DAY });
    insertSubmission(db, { id: "sub_oldspam", form, owner: user, createdAt: now - 8 * DAY, spam: true, expiresAt: now - DAY });
    insertSubmission(db, { id: "sub_new", form, owner: user, createdAt: now - DAY, expiresAt: now + 29 * DAY });
    insertSubmission(db, { id: "sub_forever", form, owner: user, createdAt: now - 400 * DAY, expiresAt: null });
    expect(db.prepare(`SELECT submission_count AS s, spam_count AS p FROM forms`).get()).toEqual({ s: 3, p: 1 });

    const r = await purgeExpiredSubmissions(env, now);
    expect(r.deleted).toBe(2);
    const left = (db.prepare(`SELECT id FROM submissions ORDER BY id`).all() as { id: string }[]).map((x) => x.id);
    expect(left).toEqual(["sub_forever", "sub_new"]);
    expect(db.prepare(`SELECT submission_count AS s, spam_count AS p FROM forms`).get()).toEqual({ s: 2, p: 0 });

    expect((await purgeExpiredSubmissions(env, now)).deleted).toBe(0);
  });

  it("works in bounded batches", async () => {
    const { db, env } = setup();
    const { user, form } = seedOwner(db);
    for (let i = 0; i < 5; i++) {
      insertSubmission(db, { id: `sub_${i}`, form, owner: user, createdAt: now - 40 * DAY + i, expiresAt: now - 10 * DAY + i });
    }
    const first = await purgeExpiredBatch(env, now, 2);
    expect(first).toMatchObject({ scanned: 2, deleted: 2 });
    // Oldest expiry first.
    expect(count(db, `SELECT COUNT(*) AS n FROM submissions WHERE id IN ('sub_0', 'sub_1')`)).toBe(0);
    // The cron loop stops after maxBatches even if more remain.
    expect((await purgeExpiredSubmissions(env, now, 1, 2)).deleted).toBe(2);
    expect(count(db, `SELECT COUNT(*) AS n FROM submissions`)).toBe(1);
    expect((await purgeExpiredSubmissions(env, now, 4, 2)).deleted).toBe(1);
    expect(db.prepare(`SELECT submission_count AS s FROM forms`).get()).toEqual({ s: 0 });
  });

  it("keeps a row whose retention was lengthened since insert and corrects its expires_at", async () => {
    const { db, env } = setup();
    const { user, form } = seedOwner(db, { plan: "pro" });
    const createdAt = now - 40 * DAY;
    insertSubmission(db, { id: "sub_x", form, owner: user, createdAt, expiresAt: createdAt + 30 * DAY });
    db.exec(`UPDATE forms SET retention_days = 90`);
    const r = await purgeExpiredSubmissions(env, now);
    expect(r).toEqual({ deleted: 0, corrected: 1 });
    expect(db.prepare(`SELECT expires_at AS e FROM submissions`).get()).toEqual({ e: createdAt + 90 * DAY });
  });

  it("migration 0007 backfills expires_at for rows stored without one", () => {
    const { db } = setup();
    const { user, form } = seedOwner(db);
    insertSubmission(db, { id: "sub_a", form, owner: user, createdAt: 5, expiresAt: null });
    insertSubmission(db, { id: "sub_b", form, owner: user, createdAt: 5, spam: true, expiresAt: null });
    db.exec(readFileSync(join(import.meta.dirname, "../../migrations/0007_submission_expiry.sql"), "utf8"));
    const rows = db.prepare(`SELECT id, expires_at AS e FROM submissions ORDER BY id`).all();
    expect(rows).toEqual([
      { id: "sub_a", e: 5 + 30 * DAY },
      { id: "sub_b", e: 5 + 7 * DAY },
    ]);
  });

  it("moving a submission to Spam moves it onto the spam retention", async () => {
    const { db, env } = setup();
    const { user, form } = seedOwner(db);
    insertSubmission(db, { id: "sub_m", form, owner: user, createdAt: 10, expiresAt: 10 + 30 * DAY });
    await markSpam(env, user, form, ["sub_m"], true);
    expect(db.prepare(`SELECT expires_at AS e FROM submissions`).get()).toEqual({ e: 10 + 7 * DAY });
    await markSpam(env, user, form, ["sub_m"], false);
    expect(db.prepare(`SELECT expires_at AS e FROM submissions`).get()).toEqual({ e: 10 + 30 * DAY });
  });
});
