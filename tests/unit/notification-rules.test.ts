import { describe, expect, it } from "vitest";
import { checkRecipientRules, cleanCustomTemplate, duplicateForm, getFormDetail, updateFormSettings } from "../../src/server/app/forms";
import { FREE_LIMITS, featureLimits } from "../../src/server/app/features";
import { formSettingsSchema } from "../../src/server/app/validation";
import { handleQueue } from "../../src/server/consumer";
import {
  fieldsTableHtml,
  fillCustomTokens,
  renderCustomHtml,
  safeUrl,
  sanitizeEmailHtml,
  sanitizeStyle,
} from "../../src/server/email/customHtml";
import { renderDigest } from "../../src/server/email/templates/digest";
import { renderNotification } from "../../src/server/email/templates/notification";
import type { Env, Job, PendingSubmission } from "../../src/server/env";
import {
  DIGEST_LIST_MAX,
  digestWindowEnd,
  digestWindowStart,
  handleDigestJob,
  scheduleDigests,
  utcDay,
} from "../../src/server/notifications/digest";
import { matchesCondition, routeSubmission, type RoutingRecipient } from "../../src/server/notifications/rules";
import type { RecipientCondition } from "../../src/server/app/types";
import { idAt } from "../../src/server/ids";
import { createD1, createKv, seedOwner } from "./helpers/d1";

// ------------------------------------------------------------------------------------------------ helpers

type Db = ReturnType<typeof createD1>["db"];

function setup(extra: Partial<Env> = {}) {
  const { db, d1 } = createD1();
  const { kv } = createKv();
  const sent: Job[] = [];
  const env = {
    DB: d1,
    CACHE: kv,
    JOBS: {
      send: async (j: Job) => void sent.push(j),
      sendBatch: async (b: { body: Job }[]) => void sent.push(...b.map((x) => x.body)),
    },
    ENVIRONMENT: "development",
    SECRET_KEY: "test-secret-key",
    APP_NAME: "WebfreeForm",
    MAIL_FROM: "notifications@notify.example.test",
    APP_HOST: "app.example.test",
    API_HOST: "api.example.test",
    ...extra,
  } as unknown as Env;
  const { user, form } = seedOwner(db, { email: "owner@example.test" });
  const addr = (id: string, email: string) =>
    db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, verified_at, created_at) VALUES (?, ?, ?, 1, 1)`).run(id, user, email);
  const link = (id: string, o: { delivery?: string; field?: string; op?: string; value?: string | null; frequency?: string } = {}) =>
    db
      .prepare(
        `INSERT INTO form_recipients (form_id, address_id, created_at, delivery, cond_field, cond_op, cond_value, frequency) VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
      )
      .run(form, id, o.delivery ?? "to", o.field ?? null, o.op ?? null, o.value ?? null, o.frequency ?? "instant");
  return { db, env, user, form, sent, addr, link };
}
type T = ReturnType<typeof setup>;

const run = async (env: Env, jobs: Job[]) => {
  const acked: Job[] = [];
  const retried: Job[] = [];
  await handleQueue(
    { messages: jobs.map((body) => ({ body, attempts: 1, ack: () => acked.push(body), retry: () => retried.push(body) })) } as unknown as MessageBatch<Job>,
    env,
  );
  return { acked, retried };
};

let seq = 0;
const pending = (t: T, fields: Record<string, string>, extra: Partial<PendingSubmission> = {}): PendingSubmission => ({
  id: `sub_${String(++seq).padStart(26, "0")}`,
  formId: t.form,
  ownerId: t.user,
  createdAt: Date.now(),
  isSpam: false,
  spamReason: null,
  email: "visitor@example.test",
  senderName: "Ada",
  subject: null,
  fromName: null,
  replyTo: null,
  siteUrl: null,
  ipHash: null,
  userAgent: null,
  country: null,
  fields,
  linkOrigin: "http://localhost:4322",
  ...extra,
});

type Out = { to_email: string; subject: string; text_body: string; html_body: string | null; headers: string };
const outbox = (db: Db) => db.prepare(`SELECT to_email, subject, text_body, html_body, headers FROM dev_outbox ORDER BY created_at, to_email`).all() as Out[];
const clearOutbox = (db: Db) => db.prepare(`DELETE FROM dev_outbox`).run();

/** Ingest, then run the notify jobs it fanned out. Returns the addresses that got an instant email. */
async function ingestAndNotify(t: T, s: PendingSubmission) {
  t.sent.length = 0;
  await run(t.env, [{ t: "ingest", submission: s }]);
  const notifies = t.sent.filter((j) => j.t === "notify");
  await run(t.env, notifies);
  return notifies.map((j) => (j as { addressId: string }).addressId).sort();
}

const cond = (field: string, op: RecipientCondition["op"], value: string | null = null): RecipientCondition => ({ field, op, value });
const R = (addressId: string, delivery: "to" | "cc" | "bcc", condition: RecipientCondition | null = null, frequency: "instant" | "daily" = "instant"): RoutingRecipient => ({
  addressId,
  email: `${addressId}@x.test`,
  delivery,
  condition,
  frequency,
});
const ids = (rs: { addressId: string }[]) => rs.map((r) => r.addressId).sort();

// ------------------------------------------------------------------------------------------------ conditions

describe("conditions", () => {
  const f = { Department: "  Sales ", message: "Need a QUOTE please", empty: "   " };

  it("is: case-insensitive, trimmed, whole value", () => {
    expect(matchesCondition(cond("Department", "is", "sales"), f)).toBe(true);
    expect(matchesCondition(cond("Department", "is", "SALES"), f)).toBe(true);
    expect(matchesCondition(cond("Department", "is", "sale"), f)).toBe(false);
  });
  it("is not", () => {
    expect(matchesCondition(cond("Department", "is_not", "support"), f)).toBe(true);
    expect(matchesCondition(cond("Department", "is_not", "Sales"), f)).toBe(false);
    // A missing field "is not" anything but empty.
    expect(matchesCondition(cond("nope", "is_not", "x"), f)).toBe(true);
  });
  it("contains", () => {
    expect(matchesCondition(cond("message", "contains", "quote"), f)).toBe(true);
    expect(matchesCondition(cond("message", "contains", "refund"), f)).toBe(false);
    expect(matchesCondition(cond("message", "contains", ""), f)).toBe(false);
  });
  it("is empty / is not empty (missing and whitespace count as empty)", () => {
    expect(matchesCondition(cond("empty", "is_empty"), f)).toBe(true);
    expect(matchesCondition(cond("missing", "is_empty"), f)).toBe(true);
    expect(matchesCondition(cond("message", "is_empty"), f)).toBe(false);
    expect(matchesCondition(cond("message", "is_not_empty"), f)).toBe(true);
    expect(matchesCondition(cond("empty", "is_not_empty"), f)).toBe(false);
  });
  it("matches the field name exactly first, then ignoring case", () => {
    expect(matchesCondition(cond("department", "is", "sales"), f)).toBe(true);
    expect(matchesCondition(cond("dept", "is", "sales"), f)).toBe(false);
  });
  it("an unknown operator never matches", () => {
    expect(matchesCondition({ field: "message", op: "regex" as never, value: ".*" }, f)).toBe(false);
  });
});

describe("routing", () => {
  it("recipients without a condition get everything", () => {
    const rs = [R("a", "to"), R("b", "cc")];
    expect(ids(routeSubmission(rs, {}).targets)).toEqual(["a", "b"]);
  });
  it("a conditioned recipient only gets matches; unconditioned ones still get everything", () => {
    const rs = [R("sales", "to", cond("topic", "is", "sales")), R("all", "bcc")];
    expect(ids(routeSubmission(rs, { topic: "Sales" }).targets)).toEqual(["all", "sales"]);
    expect(ids(routeSubmission(rs, { topic: "support" }).targets)).toEqual(["all"]);
  });
  it("fallback: nobody matches, so every To recipient gets it", () => {
    const rs = [R("sales", "to", cond("topic", "is", "sales")), R("support", "to", cond("topic", "is", "support")), R("cc", "cc", cond("topic", "is", "x"))];
    const r = routeSubmission(rs, { topic: "billing" });
    expect(r.fallback).toBe(true);
    expect(ids(r.targets)).toEqual(["sales", "support"]);
  });
  it("fallback with no To recipient left: every recipient gets it", () => {
    const rs = [R("c", "cc", cond("topic", "is", "a")), R("b", "bcc", cond("topic", "is", "b"))];
    expect(ids(routeSubmission(rs, { topic: "z" }).targets)).toEqual(["b", "c"]);
  });
  it("no fallback when at least one recipient matches, even a Bcc", () => {
    const rs = [R("to", "to", cond("topic", "is", "a")), R("b", "bcc", cond("topic", "is", "b"))];
    const r = routeSubmission(rs, { topic: "b" });
    expect(r.fallback).toBe(false);
    expect(ids(r.targets)).toEqual(["b"]);
  });
});

// ------------------------------------------------------------------------------------------------ instant fan-out

describe("instant notifications with rules", () => {
  it("sends only to matching recipients, and lists only routed Cc recipients", async () => {
    const t = setup();
    t.addr("adr_sales", "sales@example.test");
    t.addr("adr_support", "support@example.test");
    t.addr("adr_boss", "boss@example.test");
    t.link("adr_sales", { field: "topic", op: "is", value: "sales" });
    t.link("adr_support", { delivery: "cc", field: "topic", op: "is", value: "support" });
    t.link("adr_boss", { delivery: "bcc" });

    expect(await ingestAndNotify(t, pending(t, { topic: "Sales", message: "hi" }))).toEqual(["adr_boss", "adr_sales"]);
    const mails = outbox(t.db);
    expect(mails.map((m) => m.to_email).sort()).toEqual(["boss@example.test", "sales@example.test"]);
    // support@ is a Cc recipient that did not get this submission, so it is not listed as copied.
    for (const m of mails) expect(m.text_body).not.toContain("support@example.test");

    clearOutbox(t.db);
    expect(await ingestAndNotify(t, pending(t, { topic: "support" }))).toEqual(["adr_boss", "adr_support"]);
    const toBoss = outbox(t.db).find((m) => m.to_email === "boss@example.test")!;
    expect(toBoss.text_body).toContain("Copied to: support@example.test");
  });

  it("never emails nobody: with no match, the To recipients get it", async () => {
    const t = setup();
    t.addr("adr_a", "a@example.test");
    t.addr("adr_b", "b@example.test");
    t.link("adr_a", { field: "topic", op: "is", value: "a" });
    t.link("adr_b", { delivery: "cc", field: "topic", op: "is", value: "b" });
    expect(await ingestAndNotify(t, pending(t, { topic: "other" }))).toEqual(["adr_a"]);
    expect(outbox(t.db).map((m) => m.to_email)).toEqual(["a@example.test"]);
  });

  it("daily recipients get no instant email", async () => {
    const t = setup();
    t.addr("adr_now", "now@example.test");
    t.addr("adr_daily", "daily@example.test");
    t.link("adr_now");
    t.link("adr_daily", { frequency: "daily" });
    expect(await ingestAndNotify(t, pending(t, { a: "b" }))).toEqual(["adr_now"]);
    expect(outbox(t.db).map((m) => m.to_email)).toEqual(["now@example.test"]);
  });

  it("a queued notify job is dropped if the recipient switched to daily before it ran", async () => {
    const t = setup();
    t.addr("adr_x", "x@example.test");
    t.link("adr_x");
    const s = pending(t, { a: "b" });
    t.sent.length = 0;
    await run(t.env, [{ t: "ingest", submission: s }]);
    t.db.prepare(`UPDATE form_recipients SET frequency = 'daily'`).run();
    await run(t.env, t.sent.filter((j) => j.t === "notify"));
    expect(outbox(t.db)).toHaveLength(0);
  });

  it("a daily recipient that is the only fallback target is not mailed instantly (it gets the digest)", async () => {
    const t = setup();
    t.addr("adr_a", "a@example.test");
    t.link("adr_a", { field: "topic", op: "is", value: "x", frequency: "daily" });
    expect(await ingestAndNotify(t, pending(t, { topic: "y" }))).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ digest

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 13 Dec 2026, 08:02 UTC. */
const NOW = Date.UTC(2026, 11, 13, 8, 2);

/** Stores a submission under a real, time-ordered id (the digest window is an id range) and returns that id. */
function insertSub(db: Db, form: string, owner: string, name: string, createdAt: number, fields: Record<string, string>, spam = false) {
  const id = idAt("sub", createdAt) + name.replace(/^sub_/, "").toUpperCase().padStart(16, "0");
  db.prepare(`INSERT INTO submissions (id, form_id, owner_id, created_at, is_spam, fields) VALUES (?, ?, ?, ?, ?, ?)`).run(
    id,
    form,
    owner,
    createdAt,
    spam ? 1 : 0,
    JSON.stringify(fields),
  );
  return id;
}

function digestSetup() {
  const t = setup();
  t.addr("adr_daily", "daily@example.test");
  t.addr("adr_now", "now@example.test");
  t.link("adr_daily", { frequency: "daily" });
  t.link("adr_now");
  return t;
}

const digestJobs = (t: T) => t.sent.filter((j): j is Extract<Job, { t: "digest" }> => j.t === "digest");

describe("daily digest", () => {
  it("window helpers", () => {
    expect(digestWindowEnd(NOW, 8)).toBe(Date.UTC(2026, 11, 13, 8));
    expect(digestWindowStart(Date.UTC(2026, 11, 13, 8), null)).toBe(Date.UTC(2026, 11, 12, 8));
    // Carries on from the previous run (hour moved from 6 to 8), never re-lists or skips.
    expect(digestWindowStart(Date.UTC(2026, 11, 13, 8), Date.UTC(2026, 11, 12, 6))).toBe(Date.UTC(2026, 11, 12, 6));
    // A previous run long ago: back to 24 hours.
    expect(digestWindowStart(Date.UTC(2026, 11, 13, 8), Date.UTC(2026, 11, 1, 8))).toBe(Date.UTC(2026, 11, 12, 8));
    expect(utcDay(NOW)).toBe("2026-12-13");
  });

  it("is not scheduled before the form's hour", async () => {
    const t = digestSetup();
    t.db.prepare(`UPDATE forms SET digest_hour = 9`).run();
    expect(await scheduleDigests(t.env, NOW)).toEqual({ scheduled: 0, requeued: 0 });
    expect(digestJobs(t)).toHaveLength(0);
  });

  it("schedules one digest per recipient per day and sends it once", async () => {
    const t = digestSetup();
    const ada = insertSub(t.db, t.form, t.user, "sub_a", NOW - 2 * HOUR, { name: "Ada", email: "ada@x.test", message: "Hi <b>there</b>" });
    insertSub(t.db, t.form, t.user, "sub_b", NOW - 3 * HOUR, { name: "Bo" });
    insertSub(t.db, t.form, t.user, "sub_spam", NOW - 3 * HOUR, { name: "Spam" }, true);
    insertSub(t.db, t.form, t.user, "sub_old", NOW - 30 * HOUR, { name: "Old" });
    insertSub(t.db, t.form, t.user, "sub_late", NOW - HOUR / 60, { name: "After the hour" }); // after 08:00: tomorrow's

    expect((await scheduleDigests(t.env, NOW)).scheduled).toBe(1);
    expect((await scheduleDigests(t.env, NOW + 5 * 60_000)).scheduled).toBe(0); // same day: no second run
    const [job] = digestJobs(t);
    expect(job).toEqual({ t: "digest", formId: t.form, addressId: "adr_daily", day: "2026-12-13" });

    expect(await handleDigestJob(t.env, job!, NOW)).toBe("done");
    expect(await handleDigestJob(t.env, job!, NOW)).toBe("done"); // redelivered: nothing more
    await run(t.env, [job!]); // and through the queue loop
    const mails = outbox(t.db);
    expect(mails).toHaveLength(1);
    const m = mails[0]!;
    expect(m.to_email).toBe("daily@example.test");
    expect(m.subject).toBe("Daily digest: F (2 new submissions)");
    expect(m.text_body).toContain("Ada");
    expect(m.text_body).toContain("Bo");
    expect(m.text_body).not.toContain("Spam");
    expect(m.text_body).not.toContain("Old");
    expect(m.text_body).not.toContain("After the hour");
    expect(m.html_body).toContain("Hi &lt;b&gt;there&lt;/b&gt;");
    expect(m.html_body).toContain(`https://app.example.test/forms/${t.form}/submissions?s=${ada}`);
    expect(m.html_body).toContain("verified recipient");
    expect(m.html_body).toContain("https://api.example.test/u/adr_daily.");
    expect(JSON.parse(m.headers)["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    const row = t.db.prepare(`SELECT outcome, listed FROM digest_runs`).get() as { outcome: string; listed: number };
    expect(row).toEqual({ outcome: "sent", listed: 2 });

    // The next day's window starts where this one ended: "After the hour" is listed then, once.
    clearOutbox(t.db);
    t.sent.length = 0;
    await scheduleDigests(t.env, NOW + DAY);
    await run(t.env, digestJobs(t));
    const next = outbox(t.db);
    expect(next).toHaveLength(1);
    expect(next[0]!.text_body).toContain("After the hour");
    expect(next[0]!.text_body).not.toContain("Ada");
  });

  it("sends nothing when no submission matched", async () => {
    const t = digestSetup();
    await scheduleDigests(t.env, NOW);
    await run(t.env, digestJobs(t));
    expect(outbox(t.db)).toHaveLength(0);
    expect((t.db.prepare(`SELECT outcome FROM digest_runs`).get() as { outcome: string }).outcome).toBe("empty");
  });

  it("applies the recipient's condition and the fallback", async () => {
    const t = setup();
    t.addr("adr_daily", "daily@example.test");
    t.addr("adr_other", "other@example.test");
    t.link("adr_daily", { field: "topic", op: "contains", value: "sales", frequency: "daily" });
    t.link("adr_other", { field: "topic", op: "is", value: "support" });
    insertSub(t.db, t.form, t.user, "sub_1", NOW - HOUR, { topic: "Sales lead", name: "Match" });
    insertSub(t.db, t.form, t.user, "sub_2", NOW - HOUR, { topic: "support", name: "OtherOnly" });
    insertSub(t.db, t.form, t.user, "sub_3", NOW - HOUR, { topic: "billing", name: "NobodyMatches" });
    await scheduleDigests(t.env, NOW);
    await run(t.env, digestJobs(t));
    const m = outbox(t.db)[0]!;
    expect(m.text_body).toContain("Match");
    expect(m.text_body).not.toContain("OtherOnly");
    // Nobody matched: both are To recipients, so the fallback includes the daily one.
    expect(m.text_body).toContain("NobodyMatches");
  });

  it("leaves out submissions the recipient already got instantly", async () => {
    const t = digestSetup();
    const instant = insertSub(t.db, t.form, t.user, "sub_1", NOW - HOUR, { name: "Instant" });
    insertSub(t.db, t.form, t.user, "sub_2", NOW - HOUR, { name: "Digest" });
    t.db.prepare(`INSERT INTO notification_sends (submission_id, address_id, claimed_at, sent_at) VALUES (?, 'adr_daily', 1, 1)`).run(instant);
    await scheduleDigests(t.env, NOW);
    await run(t.env, digestJobs(t));
    const m = outbox(t.db)[0]!;
    expect(m.text_body).toContain("Digest");
    expect(m.text_body).not.toContain("Instant");
  });

  it(`lists at most ${DIGEST_LIST_MAX}, then "and N more" with a dashboard link`, async () => {
    const t = digestSetup();
    for (let i = 0; i < DIGEST_LIST_MAX + 5; i++) insertSub(t.db, t.form, t.user, `sub_${String(i).padStart(4, "0")}`, NOW - 5 * HOUR + i, { n: `row${i}` });
    await scheduleDigests(t.env, NOW);
    await run(t.env, digestJobs(t));
    const m = outbox(t.db)[0]!;
    expect(m.subject).toBe(`Daily digest: F (${DIGEST_LIST_MAX + 5} new submissions)`);
    expect(m.html_body).toContain("And 5 more.");
    expect(m.html_body).toContain(`href="https://app.example.test/forms/${t.form}/submissions"`);
    expect(m.text_body).toContain(`row${DIGEST_LIST_MAX - 1}`);
    expect(m.text_body).not.toContain(`row${DIGEST_LIST_MAX}\n`);
    expect((m.html_body!.match(/>Open</g) ?? []).length).toBe(DIGEST_LIST_MAX);
  });

  it("skips a recipient that is no longer deliverable", async () => {
    const t = digestSetup();
    insertSub(t.db, t.form, t.user, "sub_1", NOW - HOUR, { name: "x" });
    await scheduleDigests(t.env, NOW);
    t.db.prepare(`UPDATE recipient_addresses SET unsubscribed_at = 1 WHERE id = 'adr_daily'`).run();
    await run(t.env, digestJobs(t));
    expect(outbox(t.db)).toHaveLength(0);
    expect((t.db.prepare(`SELECT outcome FROM digest_runs`).get() as { outcome: string }).outcome).toBe("skipped");
  });

  it("a temporary failure releases the claim and retries; a fresh claim blocks a parallel job", async () => {
    let fail = true;
    const sends: unknown[] = [];
    const t = digestSetup();
    (t.env as { ENVIRONMENT: string }).ENVIRONMENT = "production";
    (t.env as unknown as { EMAIL: unknown }).EMAIL = {
      send: async (m: unknown) => {
        if (fail) throw Object.assign(new Error("busy"), { code: "E_RATE_LIMIT_EXCEEDED" });
        sends.push(m);
        return { messageId: "m1" };
      },
    };
    insertSub(t.db, t.form, t.user, "sub_1", NOW - HOUR, { name: "x" });
    await scheduleDigests(t.env, NOW);
    const job = digestJobs(t)[0]!;
    const first = await handleDigestJob(t.env, job, NOW);
    expect(first).toEqual({ retryAfterSeconds: 300 });
    expect((t.db.prepare(`SELECT claimed_at, sent_at FROM digest_runs`).get() as { claimed_at: number | null }).claimed_at).toBeNull();

    // Another attempt holds a fresh claim: this one waits instead of sending.
    t.db.prepare(`UPDATE digest_runs SET claimed_at = ?`).run(NOW);
    expect(await handleDigestJob(t.env, job, NOW + 1000)).toEqual({ retryAfterSeconds: 120 });
    // Stale claim (crashed attempt): taken over and sent once.
    fail = false;
    expect(await handleDigestJob(t.env, job, NOW + 11 * 60_000)).toBe("done");
    expect(await handleDigestJob(t.env, job, NOW + 12 * 60_000)).toBe("done");
    expect(sends).toHaveLength(1);
  });

  it("re-enqueues a run whose job was lost, but never re-sends a finished one", async () => {
    const t = digestSetup();
    insertSub(t.db, t.form, t.user, "sub_1", NOW - HOUR, { name: "x" });
    await scheduleDigests(t.env, NOW);
    t.sent.length = 0; // the job was lost
    const later = NOW + 40 * 60_000;
    expect(await scheduleDigests(t.env, later)).toEqual({ scheduled: 0, requeued: 1 });
    await run(t.env, digestJobs(t));
    expect(outbox(t.db)).toHaveLength(1);
    t.sent.length = 0;
    expect(await scheduleDigests(t.env, later + 40 * 60_000)).toEqual({ scheduled: 0, requeued: 0 });
  });

  it("renders a text part, escapes values and always has the footer", () => {
    const d = renderDigest({
      appName: "WebfreeForm",
      formName: "Contact <script>",
      day: "2026-12-13",
      items: [{ id: "s1", submittedAt: NOW, fields: { "<img src=x>": "\"quoted\" & <b>bold</b>" }, url: null }],
      more: 0,
      inboxUrl: null,
      unsubscribeUrl: "https://api.example.test/u/adr_1.sig",
    });
    expect(d.subject).toBe("Daily digest: Contact <script> (1 new submission)");
    expect(d.html).not.toContain("<script>");
    expect(d.html).not.toContain("<img");
    expect(d.html).toContain("&lt;b&gt;bold&lt;/b&gt;");
    expect(d.text).toContain("Stop these emails: https://api.example.test/u/adr_1.sig");
    expect(d.html).toContain(">Unsubscribe</a>");
  });
});

// ------------------------------------------------------------------------------------------------ sanitiser

describe("custom HTML sanitiser", () => {
  const s = (html: string) => sanitizeEmailHtml(html);
  const vectors: [string, string][] = [
    [`<script>alert(1)</script>ok`, "ok"],
    [`<SCRIPT SRC=//x.test/x.js></SCRIPT>ok`, "ok"],
    [`<scr<script>ipt>alert(1)</script>`, "ipt&gt;alert(1)"],
    [`<img src=x onerror=alert(1)>`, "<img>"],
    [`<img src="https://x.test/a.png" onerror="alert(1)">`, `<img src="https://x.test/a.png">`],
    [`<img/src="https://x.test/a.png"/onload=alert(1)>`, `<img src="https://x.test/a.png">`],
    [`<a href="javascript:alert(1)">x</a>`, "<a>x</a>"],
    [`<a href="JaVaScRiPt:alert(1)">x</a>`, "<a>x</a>"],
    [`<a href=" javascript:alert(1)">x</a>`, "<a>x</a>"],
    [`<a href="java&#115;cript:alert(1)">x</a>`, "<a>x</a>"],
    [`<a href="&#x6A;avascript&colon;alert(1)">x</a>`, "<a>x</a>"],
    [`<a href="jav&#x09;ascript:alert(1)">x</a>`, "<a>x</a>"],
    [`<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>`, "<a>x</a>"],
    [`<a href="vbscript:msgbox">x</a>`, "<a>x</a>"],
    [`<a href="//evil.test">x</a>`, "<a>x</a>"],
    [`<a href="http://plain.test">x</a>`, "<a>x</a>"],
    [`<img src="data:image/png;base64,AAAA">`, "<img>"],
    [`<img src="mailto:a@b.test">`, "<img>"],
    [`<iframe src="https://x.test"></iframe>ok`, "ok"],
    [`<iframe srcdoc="<script>alert(1)</script>">inner</iframe>ok`, "ok"],
    [`<object data="https://x.test/x.swf"><param name=a value=b>fallback</object>ok`, "ok"],
    [`<embed src="https://x.test/x.swf">ok`, "ok"],
    [`<form action="https://x.test"><input name=a><button>Go</button></form>ok`, "ok"],
    [`<link rel=stylesheet href="https://x.test/a.css">ok`, "ok"],
    [`<meta http-equiv="refresh" content="0;url=https://x.test">ok`, "ok"],
    [`<base href="https://x.test/">ok`, "ok"],
    [`<style>body{background:url(https://x.test/t.png)}</style>ok`, "ok"],
    [`<svg><script>alert(1)</script></svg>ok`, "ok"],
    [`<svg onload=alert(1)>ok`, ""],
    [`<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>`, ""],
    [`<!-- <script>alert(1)</script> -->ok`, "ok"],
    [`<!--[if mso]><script>alert(1)</script><![endif]-->ok`, "ok"],
    [`<![CDATA[<script>alert(1)</script>]]>ok`, "alert(1)]]&gt;ok"],
    [`<div onclick="alert(1)" ONMOUSEOVER=alert(2)>x</div>`, "<div>x</div>"],
    [`<p style="color:red;background:url(https://x.test/t)">x</p>`, `<p style="color:red">x</p>`],
    [`<p style="width:expression(alert(1))">x</p>`, "<p>x</p>"],
    [`<p style="position:fixed;top:0;color:blue">x</p>`, `<p style="top:0;color:blue">x</p>`],
    [`<p style="background:u\\72l(https://x.test)">x</p>`, "<p>x</p>"],
    [`<p style="color:red&#59;background:url(x)">x</p>`, `<p style="color:red">x</p>`],
    [`<a href="https://ok.test/?a=1&amp;b=2" target="_blank" rel="opener">x</a>`, `<a href="https://ok.test/?a=1&amp;b=2">x</a>`],
    [`<a href="mailto:hi@ok.test">x</a>`, `<a href="mailto:hi@ok.test">x</a>`],
    [`<div title='"><script>alert(1)</script>'>x</div>`, `<div title="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;">x</div>`],
    [`<template><img src=x onerror=alert(1)></template>ok`, "ok"],
    [`<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>`, `<img>"&gt;`],
    [`<textarea><img src=x onerror=alert(1)></textarea>ok`, "ok"],
    [`<title><img src=x onerror=alert(1)></title>ok`, "ok"],
    [`<x-custom onclick=alert(1)>text</x-custom>`, "text"],
    [`<img src="https://x.test/a.png"`, ""],
    [`< script>alert(1)</script>`, "&lt; script&gt;alert(1)"],
    [`a < b > c & d &amp; e &nbsp;`, "a &lt; b &gt; c &amp; d &amp; e &nbsp;"],
    [`<div><a href="https://ok.test">unclosed`, `<div><a href="https://ok.test">unclosed</a></div>`],
    [`</div></p>stray<b>x</i></b>`, "stray<b>x</b>"],
    [`<plaintext><img src=x onerror=alert(1)>`, ""],
  ];
  it.each(vectors)("%s", (input, expected) => {
    const out = s(input);
    expect(out).toBe(expected);
    // Never any event handler, script or dangerous URL in the result.
    expect(out).not.toMatch(/<script|<iframe|<object|<embed|<form|<link|<meta|<base|<svg|<style/i);
    expect(out).not.toMatch(/\son[a-z]+=/i);
    expect(out).not.toMatch(/(href|src)="\s*(javascript|data|vbscript):/i);
  });

  it("is idempotent", () => {
    for (const [input] of vectors) expect(s(s(input))).toBe(s(input));
    const rich = `<table cellpadding="4" style="border:1px solid #ccc"><tr><td colspan="2"><h1 style="font-family:&#39;Segoe UI&#39;,sans-serif">Hi &amp; welcome</h1></td></tr></table>`;
    expect(s(rich)).toBe(rich);
    expect(s(s(rich))).toBe(rich);
  });

  it("allows token URLs on save only", () => {
    expect(sanitizeEmailHtml(`<a href="{{dashboard_link}}">Open</a>`, { allowTokenUrls: true })).toBe(`<a href="{{dashboard_link}}">Open</a>`);
    expect(sanitizeEmailHtml(`<a href="{{dashboard_link}}">Open</a>`)).toBe(`<a>Open</a>`);
    expect(sanitizeEmailHtml(`<a href="{{form_name}}">x</a>`, { allowTokenUrls: true })).toBe(`<a>x</a>`);
  });

  it("safeUrl and sanitizeStyle", () => {
    expect(safeUrl("https://ok.test/a", "image")).toBe("https://ok.test/a");
    expect(safeUrl("mailto:a@b.test", "image")).toBeNull();
    expect(safeUrl("https://ok.test/\nx", "link")).toBeNull();
    expect(safeUrl("https:", "link")).toBeNull();
    expect(sanitizeStyle("COLOR: Red; z-index: 99; -moz-binding: url(x); font-size:14px")).toBe("color:Red;font-size:14px");
    expect(sanitizeStyle("background-image: image-set('x.png' 1x)")).toBe("");
    expect(sanitizeStyle("color: red /* comment */")).toBe("");
  });
});

// ------------------------------------------------------------------------------------------------ tokens and rendering

describe("custom template tokens and rendering", () => {
  const ctx = {
    formName: `Contact <"form">`,
    submittedAt: "Sun, 13 Dec 2026 08:00:00 GMT",
    fields: { name: `<img src=x onerror=alert(1)>`, Email: `a"b@x.test`, site: "javascript:alert(1)", ok: "https://ok.test/p?a=1&b=2" },
    fieldsTableHtml: fieldsTableHtml({ name: "<b>Ada</b>" }),
    dashboardLink: "https://app.example.test/forms/frm_1/submissions?s=sub_1",
  };

  it("escapes every token value", () => {
    expect(fillCustomTokens("{{form_name}}|{{ field:name }}|{{field:email}}|{{field:missing}}|{{unknown}}", ctx)).toBe(
      `Contact &lt;&quot;form&quot;&gt;|&lt;img src=x onerror=alert(1)&gt;|a&quot;b@x.test||{{unknown}}`,
    );
    expect(fillCustomTokens("{{submitted_at}} {{dashboard_link}}", { ...ctx, dashboardLink: null })).toBe("Sun, 13 Dec 2026 08:00:00 GMT ");
  });

  it("a value cannot add markup or a script link", () => {
    const out = renderCustomHtml(
      `<p>{{field:name}}</p><a href="{{field:site}}">site</a><a href="{{field:ok}}">ok</a><img src="{{field:site}}"><a href="{{dashboard_link}}">open</a><div title="{{field:email}}">t</div>`,
      ctx,
    );
    expect(out).toBe(
      `<p>&lt;img src=x onerror=alert(1)&gt;</p><a>site</a><a href="https://ok.test/p?a=1&amp;b=2">ok</a><img>` +
        `<a href="https://app.example.test/forms/frm_1/submissions?s=sub_1">open</a><div title="a&quot;b@x.test">t</div>`,
    );
  });

  it("{{fields_table}} is our table with escaped values", () => {
    const out = renderCustomHtml(`<div>{{fields_table}}</div>`, ctx);
    expect(out).toContain("<table");
    expect(out).toContain("&lt;b&gt;Ada&lt;/b&gt;");
    expect(out).not.toContain("<b>Ada");
  });

  it("the notification keeps the footer, unsubscribe link and a generated text part", () => {
    const { html, text } = renderNotification({
      appName: "WebfreeForm",
      formName: "Contact",
      fields: { name: "Ada", message: "Hi" },
      submittedAt: NOW,
      unsubscribeUrl: "https://api.example.test/u/adr_1.sig",
      template: "custom",
      customHtml: `<div style="display:none"><a href="https://x.test">{{field:name}}<p style="position:absolute">hide the footer`,
      dashboardUrl: "https://app.example.test/forms/f/submissions?s=s",
    });
    expect(html).toContain("because this address is a verified recipient of this form");
    expect(html).toContain(`<a href="https://api.example.test/u/adr_1.sig"`);
    // The owner's open tags are closed before our footer, and position is stripped.
    const footerAt = html!.indexOf("verified recipient");
    expect(html!.lastIndexOf("</div>", footerAt)).toBeGreaterThan(html!.indexOf("hide the footer"));
    expect(html).not.toContain("position");
    expect(text).toContain("Name: Ada");
    expect(text).toContain("Stop these emails: https://api.example.test/u/adr_1.sig");
    expect(text).not.toContain("<");
  });

  it("custom without HTML falls back to the table preset", () => {
    const a = renderNotification({ appName: "A", formName: "F", fields: { x: "1" }, submittedAt: NOW, template: "custom", customHtml: "  " });
    const b = renderNotification({ appName: "A", formName: "F", fields: { x: "1" }, submittedAt: NOW, template: "table" });
    expect(a.html).toBe(b.html);
  });

  it("an instant notification uses the stored custom template", async () => {
    const t = setup();
    t.addr("adr_a", "a@example.test");
    t.link("adr_a");
    t.db.prepare(`UPDATE forms SET email_template = 'custom', custom_template = ?`).run(`<h1>Lead: {{field:name}}</h1><a href="{{dashboard_link}}">Open</a><script>x</script>`);
    await ingestAndNotify(t, pending(t, { name: "<i>Ada</i>" }));
    const m = outbox(t.db)[0]!;
    expect(m.html_body).toContain("<h1>Lead: &lt;i&gt;Ada&lt;/i&gt;</h1>");
    expect(m.html_body).toMatch(/<a href="https:\/\/app\.example\.test\/forms\/frm_1\/submissions\?s=sub_\d+">Open<\/a>/);
    expect(m.html_body).not.toContain("<script");
    expect(m.html_body).toContain("verified recipient");
    expect(m.text_body).toContain("Name: <i>Ada</i>");
  });
});

// ------------------------------------------------------------------------------------------------ settings API

describe("settings", () => {
  it("gates: routing, digest and the custom template are on for Free", () => {
    const n = featureLimits("free").notifications;
    expect([n.routingRules, n.dailyDigest, n.customTemplate, n.templates.includes("custom")]).toEqual([true, true, true, true]);
    expect(FREE_LIMITS.notifications.customTemplate).toBe(true);
  });

  it("zod accepts the new keys and rejects bad ones", () => {
    expect(formSettingsSchema.safeParse({ recipientRules: [{ id: "adr_a", condition: { field: "topic", op: "is", value: "x" }, frequency: "daily" }], digestHour: 23 }).success).toBe(true);
    expect(formSettingsSchema.safeParse({ digestHour: 24 }).success).toBe(false);
    expect(formSettingsSchema.safeParse({ recipientRules: [{ id: "a", condition: { field: "t", op: "regex", value: "x" }, frequency: "instant" }] }).success).toBe(false);
    expect(formSettingsSchema.safeParse({ recipientRules: [{ id: "a", condition: null, frequency: "weekly" }] }).success).toBe(false);
    expect(formSettingsSchema.safeParse({ emailTemplateHtml: "x".repeat(20 * 1024 + 1) }).success).toBe(false);
  });

  it("checkRecipientRules", () => {
    const pool = ["adr_a", "adr_b"];
    expect(checkRecipientRules([{ id: "adr_a", condition: { field: " topic‮ ", op: "is_empty", value: "ignored" }, frequency: "instant" }], pool)).toEqual([
      { id: "adr_a", condition: { field: "topic", op: "is_empty", value: null }, frequency: "instant" },
    ]);
    expect(() => checkRecipientRules([{ id: "adr_x", condition: null, frequency: "instant" }], pool)).toThrow(/recipients of this form/);
    expect(() => checkRecipientRules([{ id: "adr_a", condition: null, frequency: "instant" }, { id: "adr_a", condition: null, frequency: "daily" }], pool)).toThrow();
    expect(() => checkRecipientRules([{ id: "adr_a", condition: { field: "", op: "is", value: "x" }, frequency: "instant" }], pool)).toThrow(/field name/);
    expect(() => checkRecipientRules([{ id: "adr_a", condition: { field: "t", op: "contains", value: "  " }, frequency: "instant" }], pool)).toThrow(/value/);
    expect(() => checkRecipientRules([{ id: "adr_a", condition: { field: "t", op: "nope", value: "x" }, frequency: "instant" }], pool)).toThrow(/condition/);
  });

  it("saves and returns rules, digest hour and a sanitised template; duplicate copies them", async () => {
    const t = setup();
    t.addr("adr_a", "a@example.test");
    t.addr("adr_b", "b@example.test");
    t.link("adr_a");
    t.link("adr_b");
    const owner = { id: t.user, plan: "free" };
    const d = await updateFormSettings(t.env, owner, t.form, {
      recipientRules: [
        { id: "adr_a", condition: { field: "topic", op: "contains", value: "Sales" }, frequency: "daily" },
        { id: "adr_b", condition: null, frequency: "instant" },
      ],
      digestHour: 17,
      emailTemplate: "custom",
      emailTemplateHtml: `<h1 onclick="x()">{{form_name}}</h1><a href="{{dashboard_link}}">Open</a><script>bad()</script>`,
    });
    expect(d.settings.digestHour).toBe(17);
    expect(d.settings.emailTemplate).toBe("custom");
    expect(d.settings.emailTemplateHtml).toBe(`<h1>{{form_name}}</h1><a href="{{dashboard_link}}">Open</a>`);
    expect(d.recipients.find((r) => r.id === "adr_a")).toMatchObject({ condition: { field: "topic", op: "contains", value: "Sales" }, frequency: "daily" });
    expect(d.recipients.find((r) => r.id === "adr_b")).toMatchObject({ condition: null, frequency: "instant" });

    const copy = await duplicateForm(t.env, owner, t.form);
    const c = await getFormDetail(t.env, t.user, copy.id);
    expect(c.settings.digestHour).toBe(17);
    expect(c.settings.emailTemplateHtml).toBe(d.settings.emailTemplateHtml);
    expect(c.recipients.find((r) => r.id === "adr_a")).toMatchObject({ condition: { field: "topic", op: "contains", value: "Sales" }, frequency: "daily" });

    // Clearing the HTML while "custom" is chosen is refused; switching template and clearing works.
    await expect(updateFormSettings(t.env, owner, t.form, { emailTemplateHtml: null })).rejects.toThrow(/Add your HTML/);
    const cleared = await updateFormSettings(t.env, owner, t.form, { emailTemplate: "table", emailTemplateHtml: "" });
    expect(cleared.settings.emailTemplateHtml).toBeNull();
    await expect(updateFormSettings(t.env, owner, t.form, { emailTemplate: "custom" })).rejects.toThrow(/Add your HTML/);
    await expect(updateFormSettings(t.env, owner, t.form, { digestHour: 24 })).rejects.toThrow(/0 to 23/);
  });

  it("refuses templates over 20 KB and keeps only safe markup", () => {
    expect(() => cleanCustomTemplate("é".repeat(10 * 1024 + 1))).toThrow(/20 KB/);
    expect(cleanCustomTemplate("<script>x</script>")).toBeNull();
    expect(cleanCustomTemplate("<p>Hi\r\nthere</p>")).toBe("<p>Hi\nthere</p>");
  });
});
