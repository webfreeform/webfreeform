/** A queue job can run more than once and can fail halfway. The outcome must be the same as one clean run. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteSubmissions, markSpam } from "../../src/server/app/submissions";
import { handleQueue } from "../../src/server/consumer";
import type { Env, Job, PendingSubmission } from "../../src/server/env";
import { newId } from "../../src/server/ids";
import { runMonthlyReports } from "../../src/server/reports";
import { sendOwnerEmailOnce } from "../../src/server/ownerEmail";
import { createD1, createKv, insertSubmission, seedOwner } from "./helpers/d1";

/** `fail.sql`: the next query that matches throws, once. `fail.batch` / `fail.queue`: so many calls throw first. */
function setup() {
  const { db, d1 } = createD1();
  const jobs: Job[] = [];
  const fail: { sql: RegExp | null; batch: number; queue: number } = { sql: null, batch: 0, queue: 0 };
  const env = {
    DB: {
      prepare(sql: string) {
        if (fail.sql?.test(sql)) {
          fail.sql = null;
          throw new Error("D1_ERROR: network connection lost");
        }
        return d1.prepare(sql);
      },
      async batch(statements: D1PreparedStatement[]) {
        if (fail.batch-- > 0) throw new Error("D1_ERROR: network connection lost");
        return d1.batch(statements);
      },
    },
    CACHE: createKv().kv,
    JOBS: {
      send: async (j: Job) => void jobs.push(j),
      sendBatch: async (b: { body: Job }[]) => {
        if (fail.queue-- > 0) throw new Error("Queue sendBatch failed");
        jobs.push(...b.map((x) => x.body));
      },
    },
    ENVIRONMENT: "development",
    SECRET_KEY: "test-secret-key",
    APP_NAME: "WebfreeForm",
    MAIL_FROM: "notifications@notify.example.test",
  } as unknown as Env;
  const { user, form } = seedOwner(db, { email: "owner@example.test" });
  const one = <T,>(sql: string) => db.prepare(sql).get() as T;
  const outbox = () => one<{ n: number }>(`SELECT COUNT(*) AS n FROM dev_outbox`).n;
  const run = async (job: Job, attempts = 1) => {
    let out = "none";
    let delay = 0;
    const message = { body: job, attempts, ack: () => (out = "ack"), retry: (o?: { delaySeconds?: number }) => ((out = "retry"), (delay = o?.delaySeconds ?? 0)) };
    await handleQueue({ messages: [message] } as unknown as MessageBatch<Job>, env);
    return { out, delay };
  };
  return { db, env, jobs, fail, user, form, one, outbox, run };
}
type Ctx = ReturnType<typeof setup>;

afterEach(() => vi.useRealTimers());

describe("storing a submission", () => {
  const submission = (t: Ctx, over: Partial<PendingSubmission> = {}): PendingSubmission => ({
    id: newId("sub"), formId: t.form, ownerId: t.user, createdAt: Date.now(), isSpam: false, spamReason: null, email: "v@example.test", senderName: "Ada",
    subject: null, fromName: null, replyTo: null, siteUrl: null, ipHash: null, userAgent: null, country: null, fields: { message: "Hi" }, ...over,
  });
  const facts = (t: Ctx) => ({
    stored: t.one<{ n: number }>(`SELECT COUNT(*) AS n FROM submissions`).n,
    counted: t.one<{ n: number }>(`SELECT submission_count AS n FROM forms`).n,
    usage: t.one<{ n: number } | undefined>(`SELECT submissions AS n FROM usage`)?.n ?? 0,
    notify: t.jobs.filter((j) => j.t === "notify").length,
  });
  const recipient = (t: Ctx) => {
    t.db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, verified_at, created_at) VALUES ('adr_1', ?, 'to@example.test', 1, 1)`).run(t.user);
    t.db.prepare(`INSERT INTO form_recipients (form_id, address_id, created_at, delivery) VALUES (?, 'adr_1', 1, 'to')`).run(t.form);
  };

  it.each([
    ["the notification could not be queued", (t: Ctx) => (t.fail.queue = 1)],
    ["the database was away", (t: Ctx) => (t.fail.batch = 1)],
  ])("is stored, counted and emailed once when %s", async (_why, breakIt) => {
    const t = setup();
    recipient(t);
    breakIt(t);
    const job: Job = { t: "ingest", submission: submission(t) };
    expect((await t.run(job)).out).toBe("retry");
    expect((await t.run(job, 2)).out).toBe("ack");
    expect(facts(t)).toEqual({ stored: 1, counted: 1, usage: 1, notify: 1 });
  });

  it("does not come back when the owner deletes it before the retry", async () => {
    const t = setup();
    recipient(t);
    t.fail.queue = 1;
    const job: Job = { t: "ingest", submission: submission(t) };
    expect((await t.run(job)).out).toBe("retry");
    await deleteSubmissions(t.env, t.user, t.form, [job.submission.id]);
    expect((await t.run(job, 2)).out).toBe("ack");
    expect(facts(t)).toMatchObject({ stored: 0, usage: 1, notify: 0 });
  });

  it("spam the owner moved to the inbox before the retry is not emailed", async () => {
    const t = setup();
    recipient(t);
    t.fail.sql = /UPDATE uploads/;
    const job: Job = { t: "ingest", submission: submission(t, { isSpam: true, spamReason: "keyword", uploadIds: ["upl_01JABCDEFGHJKMNPQRSTVWXYZ0"] }) };
    expect((await t.run(job)).out).toBe("retry");
    await markSpam(t.env, t.user, t.form, [job.submission.id], false);
    expect((await t.run(job, 2)).out).toBe("ack");
    expect(facts(t)).toMatchObject({ stored: 1, notify: 0 });
  });

  it("counts once when the queue delivers the same job twice", async () => {
    const t = setup();
    recipient(t);
    const job: Job = { t: "ingest", submission: submission(t) };
    await t.run(job);
    await t.run(job, 2);
    expect(facts(t)).toMatchObject({ stored: 1, counted: 1, usage: 1 });
  });
});

it("the autoresponder still answers after one database error between its claim and the send", async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 22, 10) });
  const t = setup();
  t.db.prepare(
    `UPDATE forms SET autoresponder_enabled = 1, autoresponder_subject = 'Thanks', autoresponder_message = 'Got it',
            autoresponder_reply_to = 'owner@example.test', captcha_provider = 'turnstile' WHERE id = ?`,
  ).run(t.form);
  insertSubmission(t.db, { id: "sub_1", form: t.form, owner: t.user, createdAt: Date.now(), expiresAt: null });
  t.db.prepare(`UPDATE submissions SET email = 'v@example.com'`).run();
  t.fail.sql = /INSERT INTO dev_outbox/;
  const job: Job = { t: "autorespond", submissionId: "sub_1", formId: t.form };
  const first = await t.run(job);
  expect(t.fail.sql).toBeNull(); // the error did happen
  expect(first.out).toBe("retry");
  vi.setSystemTime(Date.now() + first.delay * 1000);
  expect((await t.run(job, 2)).out).toBe("ack");
  expect(t.outbox()).toBe(1);
});

describe("account emails that go out once a month", () => {
  const mail = { subject: "S", text: "T", html: "<p>T</p>" };
  const claims = (t: Ctx) => t.one<{ n: number }>(`SELECT COUNT(*) AS n FROM owner_email_log`).n;

  it("an error while building one gives the claim back, so the next run sends it", async () => {
    const t = setup();
    const o = { ownerId: t.user, to: "owner@example.test", kind: "quota_80", period: "2026-12" };
    await expect(sendOwnerEmailOnce(t.env, o, async () => Promise.reject(new Error("D1_ERROR")))).rejects.toThrow("D1_ERROR");
    expect(claims(t)).toBe(0);
    expect(await sendOwnerEmailOnce(t.env, o, async () => mail)).toBe(true);
    expect(await sendOwnerEmailOnce(t.env, o, async () => mail)).toBe(false);
    expect(t.outbox()).toBe(1);
  });

  it("an owner who doesn't want it is asked once, not on every submission", async () => {
    const t = setup();
    const o = { ownerId: t.user, to: "owner@example.test", kind: "quota_80", period: "2026-12" };
    expect(await sendOwnerEmailOnce(t.env, o, async () => null)).toBe(false);
    expect(claims(t)).toBe(1);
    expect(t.outbox()).toBe(0);
  });

  it("one account's failed report doesn't stop the reports after it", async () => {
    const t = setup();
    seedOwner(t.db, { user: "usr_2", form: "frm_2", email: "second@example.test" });
    const now = Date.UTC(2026, 11, 2, 12);
    t.fail.sql = /SELECT submissions, spam_submissions, emails_sent FROM usage/;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await runMonthlyReports(t.env, now)).toEqual({ sent: 1 });
    expect(quiet).toHaveBeenCalled();
    expect(await runMonthlyReports(t.env, now)).toEqual({ sent: 1 }); // the one that failed
    expect(await runMonthlyReports(t.env, now)).toEqual({ sent: 0 });
    quiet.mockRestore();
  });
});
