import { beforeEach, describe, expect, it, vi } from "vitest";
import { autoresponderPublicRoutes } from "../../src/server/autoresponder/routes";
import {
  AUTORESPOND_MAX_ATTEMPTS,
  autoresponderEmailHash,
  enqueueAutoresponder,
  handleAutorespondJob,
  isRoleAddress,
} from "../../src/server/autoresponder";
import { deleteSubmissions } from "../../src/server/app/submissions";
import { handleQueue } from "../../src/server/consumer";
import type { Env, Job, PendingSubmission } from "../../src/server/env";
import { resetBlockedDomainCache } from "../../src/server/spam";
import { autoresponderBlockToken, verifyAutoresponderBlockToken } from "../../src/server/unsubscribe";
import { createD1, createKv, seedOwner } from "./helpers/d1";

type DB = ReturnType<typeof createD1>["db"];

beforeEach(() => resetBlockedDomainCache());

function setup(opts: { captcha?: string; prod?: boolean; send?: (m: Record<string, unknown>) => Promise<{ messageId?: string }> } = {}) {
  const { db, d1 } = createD1();
  const { kv } = createKv();
  const sent: Job[] = [];
  const mails: Record<string, unknown>[] = [];
  const env = {
    DB: d1,
    CACHE: kv,
    JOBS: { send: async (j: Job) => void sent.push(j), sendBatch: async (b: { body: Job }[]) => void sent.push(...b.map((x) => x.body)) },
    ENVIRONMENT: opts.prod ? "production" : "development",
    EMAIL: {
      send: async (m: Record<string, unknown>) => {
        mails.push(m);
        return opts.send ? opts.send(m) : { messageId: "m1" };
      },
    },
    API_HOST: "api.example.test",
    SECRET_KEY: "test-secret-key",
    APP_NAME: "WebfreeForm",
    MAIL_FROM: "notifications@notify.example.test",
  } as unknown as Env;
  const { user, form } = seedOwner(db, { email: "owner@example.test" });
  db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, verified_at, created_at) VALUES ('adr_1', ?, 'team@example.test', 1, 1)`).run(user);
  db.prepare(
    `UPDATE forms SET captcha_provider = ?1, autoresponder_enabled = 1, autoresponder_subject = 'Thanks for writing',
            autoresponder_message = 'We will reply within two days.', autoresponder_from_name = 'Acme',
            autoresponder_reply_to = 'team@example.test', website = 'https://acme.example.test/contact'`,
  ).run(opts.captcha ?? "turnstile");
  return { db, env, user, form, sent, mails };
}

let n = 0;
function submission(db: DB, form: string, user: string, email = "visitor@example.test", spam = false) {
  const id = `sub_${String(++n).padStart(4, "0")}`;
  db.prepare(`INSERT INTO submissions (id, form_id, owner_id, created_at, is_spam, email, fields) VALUES (?, ?, ?, ?, ?, ?, '{"a":"b"}')`).run(
    id,
    form,
    user,
    Date.now(),
    spam ? 1 : 0,
    email,
  );
  return id;
}

const job = (form: string, submissionId: string): Extract<Job, { t: "autorespond" }> => ({ t: "autorespond", submissionId, formId: form, origin: null });
const outbox = (db: DB) => db.prepare(`SELECT to_email, from_header, reply_to, subject, text_body, html_body, headers FROM dev_outbox`).all() as {
  to_email: string; from_header: string; reply_to: string | null; subject: string; text_body: string; html_body: string; headers: string;
}[];
const rows = (db: DB) => db.prepare(`SELECT submission_id, status, reason FROM autoresponder_sends ORDER BY submission_id`).all() as { submission_id: string; status: string; reason: string | null }[];

describe("enqueue", () => {
  const p = (form: string, user: string, extra: Partial<PendingSubmission> = {}) =>
    ({ id: "sub_x", formId: form, ownerId: user, createdAt: 1, isSpam: false, email: "v@example.test", linkOrigin: null, ...extra }) as PendingSubmission;
  it("queues one job only for a clean submission with an email, when the form has it on", async () => {
    const t = setup();
    await enqueueAutoresponder(t.env, p(t.form, t.user));
    await enqueueAutoresponder(t.env, p(t.form, t.user, { isSpam: true }));
    await enqueueAutoresponder(t.env, p(t.form, t.user, { email: null }));
    expect(t.sent).toEqual([{ t: "autorespond", submissionId: "sub_x", formId: t.form, origin: null }]);
    t.db.prepare(`UPDATE forms SET autoresponder_enabled = 0`).run();
    await enqueueAutoresponder(t.env, p(t.form, t.user));
    expect(t.sent).toHaveLength(1);
  });

  it("the consumer never queues it for spam", async () => {
    const t = setup();
    const s = p(t.form, t.user, { isSpam: true, spamReason: "x", fields: { a: "b" } } as Partial<PendingSubmission>);
    await handleQueue({ messages: [{ body: { t: "ingest", submission: s }, attempts: 1, ack() {}, retry() {} }] } as unknown as MessageBatch<Job>, t.env);
    expect(t.sent.filter((j) => j.t === "autorespond")).toEqual([]);
  });
});

describe("sending", () => {
  it("sends our fixed layout with the owner's text, block link and safe headers", async () => {
    const t = setup();
    const sid = submission(t.db, t.form, t.user, "Visitor@Example.test");
    expect(await handleAutorespondJob(t.env, job(t.form, sid))).toBe("done");
    const [m] = outbox(t.db);
    expect(m!.to_email).toBe("visitor@example.test");
    expect(m!.from_header).toBe("Acme <notifications@notify.example.test>");
    expect(m!.reply_to).toBe("team@example.test");
    expect(m!.subject).toBe("Thanks for writing");
    expect(m!.text_body).toContain("We will reply within two days.");
    expect(m!.text_body).toContain('someone submitted the form "F" on acme.example.test with this email address');
    expect(m!.text_body).not.toContain("a: b"); // never a copy of the fields
    const h = JSON.parse(m!.headers);
    expect(h["Auto-Submitted"]).toBe("auto-replied");
    expect(h["List-Unsubscribe"]).toMatch(/^<https:\/\/api\.example\.test\/ar\/[A-Za-z0-9_-]+>$/);
    expect(h["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    const url = /Not you\? Block these emails: (\S+)/.exec(m!.text_body)![1]!;
    expect(await verifyAutoresponderBlockToken(t.env, url.split("/ar/")[1])).toEqual({ formId: t.form, email: "visitor@example.test" });
    expect(rows(t.db)).toEqual([{ submission_id: sid, status: "sent", reason: null }]);
    const usage = t.db.prepare(`SELECT emails_sent FROM usage`).get() as { emails_sent: number };
    expect(usage.emails_sent).toBe(1);
  });

  it("drops a reply-to that is no longer a verified linked email", async () => {
    const t = setup();
    t.db.prepare(`UPDATE recipient_addresses SET verified_at = NULL`).run();
    await handleAutorespondJob(t.env, job(t.form, submission(t.db, t.form, t.user)));
    expect(outbox(t.db)[0]!.reply_to).toBeNull();
  });

  it("a redelivered job never sends twice", async () => {
    const t = setup();
    const sid = submission(t.db, t.form, t.user);
    await handleAutorespondJob(t.env, job(t.form, sid));
    await handleAutorespondJob(t.env, job(t.form, sid));
    expect(outbox(t.db)).toHaveLength(1);
  });
});

describe("guardrails", () => {
  it("skips without a captcha, for spam, when disabled and when the form is paused", async () => {
    const t = setup({ captcha: "none" });
    const a = submission(t.db, t.form, t.user);
    await handleAutorespondJob(t.env, job(t.form, a));
    t.db.prepare(`UPDATE forms SET captcha_provider = 'turnstile'`).run();
    const spam = submission(t.db, t.form, t.user, "s@example.test", true);
    await handleAutorespondJob(t.env, job(t.form, spam));
    t.db.prepare(`UPDATE forms SET status = 'paused'`).run();
    const paused = submission(t.db, t.form, t.user, "p@example.test");
    await handleAutorespondJob(t.env, job(t.form, paused));
    expect(outbox(t.db)).toHaveLength(0);
    expect(rows(t.db)).toEqual([
      { submission_id: a, status: "skipped", reason: "no_captcha" },
      { submission_id: paused, status: "skipped", reason: "disabled" },
    ]);
  });

  it("never answers a /v1 API submission: it passed no captcha (security review)", async () => {
    const t = setup();
    const sid = submission(t.db, t.form, t.user, "stranger@example.test");
    t.db.prepare(`UPDATE submissions SET source = 'api' WHERE id = ?`).run(sid);
    expect(await handleAutorespondJob(t.env, job(t.form, sid))).toBe("done");
    expect(outbox(t.db)).toHaveLength(0);
    expect(rows(t.db)).toEqual([{ submission_id: sid, status: "skipped", reason: "no_captcha" }]);
  });

  it("deleting the submission does not reset the caps (security review)", async () => {
    const t = setup();
    const first = `sub_${"0".repeat(22)}${String(++n).padStart(4, "0")}`;
    t.db.prepare(`INSERT INTO submissions (id, form_id, owner_id, created_at, is_spam, email, fields) VALUES (?, ?, ?, ?, 0, 'v@example.test', '{}')`).run(first, t.form, t.user, Date.now());
    await handleAutorespondJob(t.env, job(t.form, first));
    expect(outbox(t.db)).toHaveLength(1);
    expect(await deleteSubmissions(t.env, t.user, t.form, [first])).toEqual({ deleted: 1 });
    const second = submission(t.db, t.form, t.user, "v@example.test");
    await handleAutorespondJob(t.env, job(t.form, second));
    expect(outbox(t.db)).toHaveLength(1);
    expect(rows(t.db).find((r) => r.submission_id === second)!.reason).toBe("cap:address_form");
  });

  it("never sends owner text with a link, even if one got stored", async () => {
    const t = setup();
    t.db.prepare(`UPDATE forms SET autoresponder_message = 'Claim your prize at evil.test/win'`).run();
    await handleAutorespondJob(t.env, job(t.form, submission(t.db, t.form, t.user)));
    expect(outbox(t.db)).toHaveLength(0);
  });

  it("skips suppressed, bounced, unsubscribed, role and blocked-domain addresses", async () => {
    const t = setup();
    t.db.prepare(`INSERT INTO suppressions (email, reason, created_at) VALUES ('sup@example.test', 'complaint', 1)`).run();
    t.db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, verified_at, bounced_at, created_at) VALUES ('adr_b', ?, 'bounced@example.test', 1, 5, 1)`).run(t.user);
    t.db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, verified_at, unsubscribed_at, created_at) VALUES ('adr_u', ?, 'unsub@example.test', 1, 5, 1)`).run(t.user);
    t.db.prepare(`INSERT INTO blocked_domains (kind, domain, created_at) VALUES ('email', 'mailinator.test', 1), ('email', '.zip', 1)`).run();
    const cases: [string, string][] = [
      ["sup@example.test", "suppressed"],
      ["bounced@example.test", "suppressed"],
      ["unsub@example.test", "suppressed"],
      ["postmaster@example.test", "role_address"],
      ["x@sub.mailinator.test", "blocked_domain"],
      ["x@files.zip", "blocked_domain"],
      ["x@yopmail.com", "blocked_domain"], // the built-in throwaway list, with nothing in D1
    ];
    for (const [email, reason] of cases) {
      const sid = submission(t.db, t.form, t.user, email);
      await handleAutorespondJob(t.env, job(t.form, sid));
      expect(rows(t.db).find((r) => r.submission_id === sid)).toEqual({ submission_id: sid, status: "skipped", reason });
    }
    expect(outbox(t.db)).toHaveLength(0);
  });

  it("caps: 1 per address per form per day", async () => {
    const t = setup();
    await handleAutorespondJob(t.env, job(t.form, submission(t.db, t.form, t.user, "a@example.test")));
    const second = submission(t.db, t.form, t.user, "A@example.test");
    await handleAutorespondJob(t.env, job(t.form, second));
    expect(outbox(t.db)).toHaveLength(1);
    expect(rows(t.db).find((r) => r.submission_id === second)!.reason).toBe("cap:address_form");
  });

  it("caps: 3 per address per day across the instance", async () => {
    const t = setup();
    const hash = await autoresponderEmailHash(t.env, "a@example.test");
    for (let i = 0; i < 3; i++) {
      t.db.prepare(
        `INSERT INTO autoresponder_sends (id, form_id, owner_id, submission_id, email_hash, status, created_at) VALUES (?, ?, 'usr_x', ?, ?, 'sent', ?)`,
      ).run(`ars_${i}`, `frm_other${i}`, `sub_other${i}`, hash, Date.now() - 1000);
    }
    const sid = submission(t.db, t.form, t.user, "a@example.test");
    await handleAutorespondJob(t.env, job(t.form, sid));
    expect(outbox(t.db)).toHaveLength(0);
    expect(rows(t.db).find((r) => r.submission_id === sid)!.reason).toBe("cap:address");
  });

  it("caps: the form's daily limit, never above the plan cap", async () => {
    const t = setup();
    t.db.prepare(`UPDATE forms SET autoresponder_daily_cap = 2`).run();
    for (const e of ["a", "b", "c"]) await handleAutorespondJob(t.env, job(t.form, submission(t.db, t.form, t.user, `${e}@example.test`)));
    expect(outbox(t.db)).toHaveLength(2);
    expect(rows(t.db).at(-1)!.reason).toBe("cap:form");
  });

  it("old sends fall out of the 24-hour window", async () => {
    const t = setup();
    const hash = await autoresponderEmailHash(t.env, "a@example.test");
    t.db.prepare(
      `INSERT INTO autoresponder_sends (id, form_id, owner_id, submission_id, email_hash, status, created_at) VALUES ('ars_old', ?, ?, 'sub_old', ?, 'sent', ?)`,
    ).run(t.form, t.user, hash, Date.now() - 25 * 3_600_000);
    await handleAutorespondJob(t.env, job(t.form, submission(t.db, t.form, t.user, "a@example.test")));
    expect(outbox(t.db)).toHaveLength(1);
  });

  it("role addresses", () => {
    expect(isRoleAddress("No-Reply@x.test")).toBe(true);
    expect(isRoleAddress("abuse+tag@x.test")).toBe(true);
    expect(isRoleAddress("ada@x.test")).toBe(false);
  });
});

describe("send failures", () => {
  it("retries a temporary failure, then gives up after the last attempt", async () => {
    const send = vi.fn(async () => {
      throw Object.assign(new Error("busy"), { code: "E_RATE_LIMIT_EXCEEDED" });
    });
    const t = setup({ prod: true, send });
    const sid = submission(t.db, t.form, t.user);
    const first = await handleAutorespondJob(t.env, job(t.form, sid), 1);
    expect(first).toEqual({ retryAfterSeconds: 60 });
    expect(await handleAutorespondJob(t.env, job(t.form, sid), AUTORESPOND_MAX_ATTEMPTS)).toBe("done");
    expect(send).toHaveBeenCalledTimes(2);
    expect(rows(t.db)).toEqual([{ submission_id: sid, status: "failed", reason: "send_error" }]);
  });

  it("marks a suppressed recipient failed at once", async () => {
    const t = setup({
      prod: true,
      send: async () => {
        throw Object.assign(new Error("no"), { code: "E_RECIPIENT_SUPPRESSED" });
      },
    });
    const sid = submission(t.db, t.form, t.user);
    expect(await handleAutorespondJob(t.env, job(t.form, sid), 1)).toBe("done");
    expect(rows(t.db)).toEqual([{ submission_id: sid, status: "failed", reason: "bounced" }]);
  });

  it("sends the production payload with the header allowlist Cloudflare accepts", async () => {
    const t = setup({ prod: true });
    await handleAutorespondJob(t.env, job(t.form, submission(t.db, t.form, t.user)));
    const m = t.mails[0] as { headers: Record<string, string>; to: string };
    expect(m.to).toBe("visitor@example.test");
    expect(Object.keys(m.headers).sort()).toEqual(["Auto-Submitted", "List-Unsubscribe", "List-Unsubscribe-Post", "X-Entity-Ref-ID"]);
  });
});

describe("/ar/:token block link", () => {
  const req = (method: string, token: string) => new Request(`https://api.example.test/ar/${token}`, { method });

  it("tokens are sealed: tampered, foreign-key and junk tokens fail", async () => {
    const t = setup();
    const tok = await autoresponderBlockToken(t.env, t.form, "Visitor@Example.test");
    expect(tok).not.toContain("visitor");
    expect(await verifyAutoresponderBlockToken(t.env, tok)).toEqual({ formId: t.form, email: "visitor@example.test" });
    const flipped = tok.slice(0, 20) + (tok[20] === "A" ? "B" : "A") + tok.slice(21);
    expect(await verifyAutoresponderBlockToken(t.env, flipped)).toBeNull();
    expect(await verifyAutoresponderBlockToken({ ...t.env, SECRET_KEY: "other" } as Env, tok)).toBeNull();
    expect(await verifyAutoresponderBlockToken(t.env, "x".repeat(50))).toBeNull();
    expect(await verifyAutoresponderBlockToken(t.env, "../etc")).toBeNull();
  });

  it("GET only shows a confirm page; POST suppresses, switches the form off and tells the owner once", async () => {
    const t = setup();
    const tok = await autoresponderBlockToken(t.env, t.form, "visitor@example.test");
    const get = await autoresponderPublicRoutes.fetch(req("GET", tok), t.env);
    expect(get.status).toBe(200);
    expect(get.headers.get("content-security-policy")).toContain("default-src 'none'");
    const page = await get.text();
    expect(page).toContain("v******@example.test");
    expect(page).not.toContain("visitor@example.test");
    expect(t.db.prepare(`SELECT COUNT(*) AS n FROM suppressions`).get()).toEqual({ n: 0 });

    const post = await autoresponderPublicRoutes.fetch(req("POST", tok), t.env);
    expect(post.status).toBe(200);
    expect(t.db.prepare(`SELECT email, reason, detail FROM suppressions`).all()).toEqual([
      { email: "visitor@example.test", reason: "manual", detail: "autoresponder_block" },
    ]);
    expect(t.db.prepare(`SELECT autoresponder_enabled AS on_ FROM forms`).get()).toEqual({ on_: 0 });
    const notice = outbox(t.db).filter((m) => m.to_email === "owner@example.test");
    expect(notice).toHaveLength(1);
    expect(notice[0]!.subject).toBe("Autoresponder switched off for F");

    // Idempotent: a second POST changes nothing and sends no second notice.
    await autoresponderPublicRoutes.fetch(req("POST", tok), t.env);
    expect(outbox(t.db).filter((m) => m.to_email === "owner@example.test")).toHaveLength(1);
    const again = await (await autoresponderPublicRoutes.fetch(req("GET", tok), t.env)).text();
    expect(again).toContain("already blocked");
  });

  it("a blocked address gets no more autoresponses from any form", async () => {
    const t = setup();
    const tok = await autoresponderBlockToken(t.env, "frm_elsewhere", "visitor@example.test");
    await autoresponderPublicRoutes.fetch(req("POST", tok), t.env);
    const sid = submission(t.db, t.form, t.user);
    await handleAutorespondJob(t.env, job(t.form, sid));
    expect(rows(t.db).find((r) => r.submission_id === sid)!.reason).toBe("suppressed");
  });

  it("never suppresses the form owner's own address (a self-test)", async () => {
    const t = setup();
    const tok = await autoresponderBlockToken(t.env, t.form, "team@example.test");
    await autoresponderPublicRoutes.fetch(req("POST", tok), t.env);
    expect(t.db.prepare(`SELECT COUNT(*) AS n FROM suppressions`).get()).toEqual({ n: 0 });
    expect(t.db.prepare(`SELECT autoresponder_enabled AS on_ FROM forms`).get()).toEqual({ on_: 0 });
  });

  it("rejects a bad token with 404 and changes nothing", async () => {
    const t = setup();
    const res = await autoresponderPublicRoutes.fetch(req("POST", "x".repeat(60)), t.env);
    expect(res.status).toBe(404);
    expect(t.db.prepare(`SELECT autoresponder_enabled AS on_ FROM forms`).get()).toEqual({ on_: 1 });
  });
});
