import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { listLinkedEmails } from "../../src/server/recipients";
import { handleQueue } from "../../src/server/consumer";
import type { Env, Job } from "../../src/server/env";
import { deliverableRecipients } from "../../src/server/forms";
import { renderNotification } from "../../src/server/mailer";
import {
  emailLinkOrigin,
  listUnsubscribeHeaders,
  maskEmail,
  unsubscribeConfirmPage,
  unsubscribePost,
  unsubscribeToken,
  verifyUnsubscribeToken,
} from "../../src/server/unsubscribe";
import { createD1, createKv, seedOwner } from "./helpers/d1";

function setup(extra: Partial<Env> = {}) {
  const { db, d1 } = createD1();
  const { kv, store } = createKv();
  const sent: Job[] = [];
  const env = {
    DB: d1,
    CACHE: kv,
    JOBS: { send: async (j: Job) => void sent.push(j), sendBatch: async (b: { body: Job }[]) => void sent.push(...b.map((x) => x.body)) },
    ENVIRONMENT: "development", // the mailer writes to dev_outbox
    SECRET_KEY: "test-secret-key",
    APP_NAME: "WebfreeForm",
    MAIL_FROM: "notifications@notify.example.test",
    ...extra,
  } as unknown as Env;
  const { user, form } = seedOwner(db, { email: "owner@example.test" });
  db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, verified_at, created_at) VALUES ('adr_1', ?, 'dev@example.test', 1, 1)`).run(user);
  db.prepare(`INSERT INTO form_recipients (form_id, address_id, created_at) VALUES (?, 'adr_1', 1)`).run(form);
  const accessKey = (db.prepare(`SELECT access_key AS k FROM forms`).get() as { k: string }).k;
  const app = new Hono<{ Bindings: Env }>();
  app.get("/u/:token", unsubscribeConfirmPage);
  app.post("/u/:token", unsubscribePost);
  return { db, env, user, form, store, sent, app, accessKey };
}

const batchOf = (jobs: Job[]) => {
  const acked: Job[] = [];
  return {
    acked,
    batch: { messages: jobs.map((body) => ({ body, attempts: 1, ack: () => acked.push(body), retry: () => {} })) } as unknown as MessageBatch<Job>,
  };
};

describe("unsubscribe token", () => {
  it("round-trips and is scoped to one address", async () => {
    const { env } = setup();
    const t = await unsubscribeToken(env, "adr_1");
    expect(t).toMatch(/^adr_1\.[0-9a-f]{32}$/);
    expect(await verifyUnsubscribeToken(env, t)).toBe("adr_1");
    // The same signature does not work for another address, a changed signature, or another secret.
    expect(await verifyUnsubscribeToken(env, t.replace("adr_1", "adr_2"))).toBeNull();
    expect(await verifyUnsubscribeToken(env, t.slice(0, -1) + (t.endsWith("0") ? "1" : "0"))).toBeNull();
    expect(await verifyUnsubscribeToken({ ...env, SECRET_KEY: "other" } as Env, t)).toBeNull();
    expect(await verifyUnsubscribeToken(env, "junk")).toBeNull();
    expect(await verifyUnsubscribeToken(env, undefined)).toBeNull();
  });

  it("builds RFC 8058 headers and links on the public API host in production", () => {
    expect(listUnsubscribeHeaders("https://api.x.test/u/t")).toEqual({
      "List-Unsubscribe": "<https://api.x.test/u/t>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(emailLinkOrigin({ API_HOST: "api.x.test" } as Env, "http://evil.test")).toBe("https://api.x.test");
    expect(emailLinkOrigin({} as Env, "http://192.168.1.2:4322")).toBe("http://192.168.1.2:4322");
    expect(emailLinkOrigin({} as Env)).toBeNull();
  });

  it("masks the address on the page", () => {
    expect(maskEmail("dev@example.test")).toBe("d**@example.test");
    expect(maskEmail("a@b.c")).toBe("a**@b.c");
  });
});

describe("notification email", () => {
  it("has a visible unsubscribe link in text and HTML", () => {
    const m = renderNotification({ appName: "W", formName: "F", fields: { a: "b" }, submittedAt: 0, unsubscribeUrl: "https://api.x.test/u/adr_1.abc" });
    expect(m.text).toContain("Stop these emails: https://api.x.test/u/adr_1.abc");
    expect(m.html).toContain(`<a href="https://api.x.test/u/adr_1.abc"`);
  });

  it("every notification carries per-recipient List-Unsubscribe headers; after one-click POST no more mail", async () => {
    const { db, env, form, user, sent, app } = setup();
    db.prepare(`INSERT INTO submissions (id, form_id, owner_id, created_at, fields) VALUES ('sub_1', ?, ?, 1, '{"message":"hi"}')`).run(form, user);
    const notify: Job = { t: "notify", submissionId: "sub_1", formId: form, addressId: "adr_1", origin: "http://192.168.1.2:4322" };
    await handleQueue(batchOf([notify]).batch, env);

    const msg = db.prepare(`SELECT headers, text_body FROM dev_outbox`).get() as { headers: string; text_body: string };
    const headers = JSON.parse(msg.headers) as Record<string, string>;
    const url = `http://192.168.1.2:4322/u/${await unsubscribeToken(env, "adr_1")}`;
    expect(headers["List-Unsubscribe"]).toBe(`<${url}>`);
    expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(msg.text_body).toContain(url);

    // GET (what link scanners do) changes nothing.
    const path = new URL(url).pathname;
    const page = await app.request(path, {}, env);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<form method=\"post\">");
    expect(await deliverableRecipients(env, form)).toHaveLength(1);

    // One-click POST, as a mail provider sends it: no cookies, no Origin.
    const res = await app.request(path, { method: "POST", body: "List-Unsubscribe=One-Click", headers: { "content-type": "application/x-www-form-urlencoded" } }, env);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("You are unsubscribed");
    expect(await deliverableRecipients(env, form)).toHaveLength(0);

    // The owner sees it in the dashboard.
    const linked = await listLinkedEmails(env, { id: user, email: "owner@example.test" });
    expect(linked[0]).toMatchObject({ email: "dev@example.test", status: "unsubscribed" });

    // A queued notify job for that address now sends nothing, and ingest fans out to nobody.
    await handleQueue(batchOf([notify]).batch, env);
    expect(Number((db.prepare(`SELECT COUNT(*) AS n FROM dev_outbox`).get() as { n: number }).n)).toBe(1);
    sent.length = 0;
    await handleQueue(
      batchOf([{ t: "ingest", submission: {
        id: "sub_2", formId: form, ownerId: user, createdAt: Date.now(), isSpam: false, spamReason: null, email: null, senderName: null,
        subject: null, fromName: null, replyTo: null, siteUrl: null, ipHash: null, userAgent: null, country: null, fields: { a: "b" },
      } }]).batch,
      env,
    );
    expect(sent).toHaveLength(0);

    // Idempotent: a second POST still succeeds; GET says already unsubscribed.
    expect((await app.request(path, { method: "POST" }, env)).status).toBe(200);
    expect(await (await app.request(path, {}, env)).text()).toContain("already unsubscribed");
  });

  it("rejects forged tokens without touching the database", async () => {
    const { env, app, form } = setup();
    const res = await app.request(`/u/adr_1.${"0".repeat(32)}`, { method: "POST" }, env);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await deliverableRecipients(env, form)).toHaveLength(1);
  });
});
