import { describe, expect, it } from "vitest";
import type { Env, Job, PendingSubmission } from "../../src/server/env";
import {
  AUTO_DISABLE_AFTER,
  enqueueIntegrationDeliveries,
  handleDeliverJob,
  RETRY_DELAYS_S,
  retryDelay,
} from "../../src/server/integrations/deliver";
import { sealConfig } from "../../src/server/integrations/store";
import { verifySignature } from "../../src/server/integrations/webhook";
import { appFor, doh, insertSub, json, mockFetch, setup, TELEGRAM_ENV } from "./integrations-helpers";

type Ctx = ReturnType<typeof setup>;

async function addWebhook(ctx: Ctx, id: string, url: string, o: { enabled?: boolean; reason?: string | null; failures?: number } = {}) {
  ctx.db
    .prepare(
      `INSERT INTO integrations (id, form_id, type, enabled, config_enc, config_public, failure_count, disabled_reason, created_at, updated_at)
       VALUES (?, ?, 'webhook', ?, ?, ?, ?, ?, 0, 0)`,
    )
    .run(id, ctx.form, o.enabled === false ? 0 : 1, await sealConfig(ctx.env, { url, secret: "whsec_x" }), JSON.stringify({ host: new URL(url).hostname }), o.failures ?? 0, o.reason ?? null);
}

const pending = (ctx: Ctx, extra: Partial<PendingSubmission> = {}): PendingSubmission => ({
  id: "sub_1",
  formId: ctx.form,
  ownerId: ctx.user,
  createdAt: 1,
  isSpam: false,
  spamReason: null,
  email: null,
  senderName: null,
  subject: null,
  fromName: null,
  replyTo: null,
  siteUrl: null,
  ipHash: null,
  userAgent: null,
  country: null,
  fields: { name: "Ada" },
  ...extra,
});

const deliverJobs = (jobs: Job[]) => jobs.filter((j): j is Extract<Job, { t: "deliver" }> => j.t === "deliver");

describe("retry schedule (T13)", () => {
  it("waits 1 min, 5 min, 30 min, 2 h and 12 h, then gives up", () => {
    expect(RETRY_DELAYS_S).toEqual([60, 300, 1800, 7200, 43_200]);
    expect([1, 2, 3, 4, 5, 6].map(retryDelay)).toEqual([60, 300, 1800, 7200, 43_200, null]);
  });
});

describe("enqueueIntegrationDeliveries", () => {
  it("queues one job per enabled integration with a log row, at most 5", async () => {
    const ctx = setup();
    for (let i = 0; i < 6; i++) await addWebhook(ctx, `int_${i}`, `https://h${i}.example.com/in`);
    await addWebhook(ctx, "int_off", "https://off.example.com/in", { enabled: false });
    await enqueueIntegrationDeliveries(ctx.env, pending(ctx));
    const jobs = deliverJobs(ctx.jobs);
    expect(jobs).toHaveLength(5);
    expect(jobs.map((j) => j.integrationId)).not.toContain("int_off");
    const rows = ctx.db.prepare(`SELECT status, attempts, target FROM deliveries`).all() as { status: string; attempts: number; target: string }[];
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.status === "retrying" && r.attempts === 0)).toBe(true);
    expect(rows[0]!.target).toBe("h0.example.com");
  });

  it("never queues for spam or for integrations that are unavailable here", async () => {
    const ctx = setup();
    await addWebhook(ctx, "int_w", "https://h.example.com/in");
    ctx.db.prepare(`INSERT INTO integrations (id, form_id, type, enabled, config_enc, config_public, created_at, updated_at) VALUES ('int_t', ?, 'telegram', 1, ?, '{}', 0, 0)`).run(
      ctx.form,
      await sealConfig(ctx.env, { chatId: "1" }),
    );
    await enqueueIntegrationDeliveries(ctx.env, pending(ctx, { isSpam: true }));
    expect(ctx.jobs).toHaveLength(0);
    await enqueueIntegrationDeliveries(ctx.env, pending(ctx));
    expect(deliverJobs(ctx.jobs).map((j) => j.integrationId)).toEqual(["int_w"]);
  });

  it("uses the webhook field only for an exact match of a registered webhook (D2)", async () => {
    const ctx = setup();
    await addWebhook(ctx, "int_on", "https://on.example.com/in");
    await addWebhook(ctx, "int_req", "https://ondemand.example.com/in", { enabled: false });
    await addWebhook(ctx, "int_dead", "https://dead.example.com/in", { enabled: false, reason: "It failed 50 times in a row." });
    await enqueueIntegrationDeliveries(ctx.env, pending(ctx, { webhookRequested: "https://attacker.example.net/x" }));
    expect(deliverJobs(ctx.jobs).map((j) => j.integrationId)).toEqual(["int_on"]);
    ctx.jobs.length = 0;
    await enqueueIntegrationDeliveries(ctx.env, pending(ctx, { id: "sub_2", webhookRequested: "https://ondemand.example.com/in/" }));
    expect(deliverJobs(ctx.jobs).map((j) => j.integrationId)).toEqual(["int_on"]); // not exact
    ctx.jobs.length = 0;
    await enqueueIntegrationDeliveries(ctx.env, pending(ctx, { id: "sub_3", webhookRequested: "https://ondemand.example.com/in" }));
    expect(deliverJobs(ctx.jobs).map((j) => j.integrationId)).toEqual(["int_on", "int_req"]);
    ctx.jobs.length = 0;
    await enqueueIntegrationDeliveries(ctx.env, pending(ctx, { id: "sub_4", webhookRequested: "https://dead.example.com/in" }));
    expect(deliverJobs(ctx.jobs).map((j) => j.integrationId)).toEqual(["int_on"]);
  });

  it("a retried ingest sends what never reached the queue, and nothing that did", async () => {
    const ctx = setup();
    await addWebhook(ctx, "int_w", "https://h.example.com/in");
    const { sendBatch } = ctx.env.JOBS;
    ctx.env.JOBS.sendBatch = async () => Promise.reject(new Error("Queue sendBatch failed"));
    await expect(enqueueIntegrationDeliveries(ctx.env, pending(ctx))).rejects.toThrow();
    ctx.env.JOBS.sendBatch = sendBatch;
    await enqueueIntegrationDeliveries(ctx.env, pending(ctx));
    expect(deliverJobs(ctx.jobs)).toHaveLength(1);
    await enqueueIntegrationDeliveries(ctx.env, pending(ctx)); // its job is still waiting in the queue
    expect(deliverJobs(ctx.jobs)).toHaveLength(1);
    ctx.db.prepare(`UPDATE deliveries SET next_retry_at = next_retry_at - 3600000`).run(); // an hour overdue and never tried: lost
    await enqueueIntegrationDeliveries(ctx.env, pending(ctx));
    expect(deliverJobs(ctx.jobs).map((j) => j.deliveryId)).toEqual([deliverJobs(ctx.jobs)[0]!.deliveryId, deliverJobs(ctx.jobs)[0]!.deliveryId]);
    ctx.db.prepare(`UPDATE deliveries SET status = 'sent', attempts = 1, next_retry_at = NULL`).run();
    await enqueueIntegrationDeliveries(ctx.env, pending(ctx)); // delivered already
    expect(deliverJobs(ctx.jobs)).toHaveLength(2);
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM deliveries`).get()).toEqual({ n: 1 });
  });
});

async function queued(ctx: Ctx, fields: Record<string, string> = { name: "Ada" }) {
  insertSub(ctx.db, ctx.form, ctx.user, "sub_1", fields);
  await enqueueIntegrationDeliveries(ctx.env, pending(ctx, { fields }));
  return deliverJobs(ctx.jobs)[0]!;
}

const delivery = (ctx: Ctx) => ctx.db.prepare(`SELECT status, attempts, response_code, error, next_retry_at FROM deliveries`).get() as Record<string, unknown>;

describe("handleDeliverJob", () => {
  it("delivers a signed webhook and logs it as sent", async () => {
    const ctx = setup();
    await addWebhook(ctx, "int_w", "https://hooks.example.com/in", { failures: 3 });
    const job = await queued(ctx);
    const { calls } = mockFetch((u) => doh(u) ?? new Response("ok"));
    expect(await handleDeliverJob(ctx.env, job, 1)).toBe("done");
    expect(delivery(ctx)).toMatchObject({ status: "sent", attempts: 1, response_code: 200, error: null });
    const post = calls.find((c) => c.url === "https://hooks.example.com/in")!;
    expect(JSON.parse(post.body)).toMatchObject({ form_id: ctx.form, submission_id: "sub_1", fields: { name: "Ada" } });
    expect(await verifySignature("whsec_x", post.body, post.headers["x-webfreeform-signature"]!)).toBe(true);
    expect(ctx.db.prepare(`SELECT failure_count FROM integrations`).get()).toEqual({ failure_count: 0 });
    // A redelivered message does nothing.
    expect(await handleDeliverJob(ctx.env, job, 2)).toBe("done");
    expect(calls.filter((c) => c.url === "https://hooks.example.com/in")).toHaveLength(1);
  });

  it("retries on the schedule, then marks the delivery failed", async () => {
    const ctx = setup();
    await addWebhook(ctx, "int_w", "https://hooks.example.com/in");
    const job = await queued(ctx);
    mockFetch((u) => doh(u) ?? new Response("down", { status: 503 }));
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await handleDeliverJob(ctx.env, job, attempt)).toEqual({ retryAfterSeconds: RETRY_DELAYS_S[attempt - 1] });
      expect(delivery(ctx)).toMatchObject({ status: "retrying", attempts: attempt, response_code: 503, error: "HTTP 503: down" });
    }
    expect(await handleDeliverJob(ctx.env, job, 6)).toBe("done");
    expect(delivery(ctx)).toMatchObject({ status: "failed", attempts: 6, next_retry_at: null });
    expect(ctx.db.prepare(`SELECT failure_count, enabled FROM integrations`).get()).toEqual({ failure_count: 6, enabled: 1 });
  });

  it("counts a redirect as a failure and never follows it", async () => {
    const ctx = setup();
    await addWebhook(ctx, "int_w", "https://hooks.example.com/in");
    const job = await queued(ctx);
    const { calls } = mockFetch((u) => doh(u) ?? new Response(null, { status: 301, headers: { Location: "https://169.254.169.254/" } }));
    expect(await handleDeliverJob(ctx.env, job, 1)).toEqual({ retryAfterSeconds: 60 });
    expect(delivery(ctx)).toMatchObject({ status: "retrying", response_code: 301 });
    expect(calls.some((c) => c.url.includes("169.254"))).toBe(false);
  });

  it(`switches the integration off after ${AUTO_DISABLE_AFTER} consecutive failures and emails the owner once`, async () => {
    const ctx = setup({ ENVIRONMENT: "production" });
    await addWebhook(ctx, "int_w", "https://hooks.example.com/in", { failures: AUTO_DISABLE_AFTER - 1 });
    const job = await queued(ctx);
    mockFetch((u) => doh(u) ?? new Response("down", { status: 500 }));
    expect(await handleDeliverJob(ctx.env, job, 1)).toBe("done");
    expect(delivery(ctx)).toMatchObject({ status: "failed" });
    expect(ctx.db.prepare(`SELECT enabled, disabled_reason, failure_count FROM integrations`).get()).toEqual({
      enabled: 0,
      disabled_reason: "It failed 50 times in a row.",
      failure_count: 50,
    });
    const send = (ctx.env.EMAIL as unknown as { send: { mock: { calls: [Record<string, unknown>][] } } }).send;
    expect(send.mock.calls).toHaveLength(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ to: "usr_1@example.test", subject: 'Webhook for "F" was switched off' });
    // Later queued jobs for it are skipped.
    insertSub(ctx.db, ctx.form, ctx.user, "sub_9", { a: "b" });
    expect(await handleDeliverJob(ctx.env, { ...job, submissionId: "sub_9", deliveryId: undefined }, 1)).toBe("done");
    expect(ctx.db.prepare(`SELECT status, error FROM deliveries WHERE submission_id = 'sub_9'`).get()).toEqual({ status: "skipped", error: "The integration was switched off." });
  });

  it("skips Telegram while it is unavailable, and sends once the secrets exist", async () => {
    const ctx = setup();
    ctx.db.prepare(`INSERT INTO integrations (id, form_id, type, enabled, config_enc, config_public, created_at, updated_at) VALUES ('int_t', ?, 'telegram', 1, ?, '{}', 0, 0)`).run(
      ctx.form,
      await sealConfig(ctx.env, { chatId: "-100" }),
    );
    insertSub(ctx.db, ctx.form, ctx.user, "sub_1", { name: "Ada" });
    const job: Extract<Job, { t: "deliver" }> = { t: "deliver", submissionId: "sub_1", formId: ctx.form, integrationId: "int_t" };
    const { calls } = mockFetch(() => json({ ok: true, result: {} }));
    expect(await handleDeliverJob(ctx.env, job, 1)).toBe("done");
    expect(delivery(ctx)).toMatchObject({ status: "skipped", error: "Not available on this server yet." });
    expect(calls).toHaveLength(0);

    const on = { ...ctx.env, ...TELEGRAM_ENV } as Env;
    expect(await handleDeliverJob(on, job, 1)).toBe("done");
    const statuses = (ctx.db.prepare(`SELECT status FROM deliveries`).all() as { status: string }[]).map((r) => r.status).sort();
    expect(statuses).toEqual(["sent", "skipped"]);
    expect(calls[0]!.url).toBe(`https://api.telegram.org/bot${TELEGRAM_ENV.TELEGRAM_BOT_TOKEN}/sendMessage`);
  });

  it("switches Telegram off at once when the bot was kicked, without leaking the token", async () => {
    const ctx = setup(TELEGRAM_ENV);
    ctx.db.prepare(`INSERT INTO integrations (id, form_id, type, enabled, config_enc, config_public, created_at, updated_at) VALUES ('int_t', ?, 'telegram', 1, ?, '{}', 0, 0)`).run(
      ctx.form,
      await sealConfig(ctx.env, { chatId: "-100" }),
    );
    insertSub(ctx.db, ctx.form, ctx.user, "sub_1", { name: "Ada" });
    mockFetch(() => json({ ok: false, error_code: 403, description: "Forbidden: bot was kicked from the supergroup chat" }, 403));
    await handleDeliverJob(ctx.env, { t: "deliver", submissionId: "sub_1", formId: ctx.form, integrationId: "int_t" }, 1);
    const d = delivery(ctx);
    expect(d).toMatchObject({ status: "failed", response_code: 403 });
    expect(String(d.error)).not.toContain("SECRET-TOKEN");
    expect(ctx.db.prepare(`SELECT enabled, disabled_reason FROM integrations`).get()).toEqual({ enabled: 0, disabled_reason: "The bot can no longer post to this chat." });
  });

  it("skips deleted submissions and owner-disabled queues", async () => {
    const ctx = setup();
    await addWebhook(ctx, "int_w", "https://hooks.example.com/in");
    const job = await queued(ctx);
    ctx.db.prepare(`DELETE FROM submissions`).run();
    expect(await handleDeliverJob(ctx.env, job, 1)).toBe("done");
    expect(delivery(ctx)).toMatchObject({ status: "skipped", error: "The submission was deleted." });
  });
});

describe("dashboard API", () => {
  it("creates a webhook after the SSRF check, shows the secret once and never returns the URL", async () => {
    const ctx = setup();
    const call = appFor(ctx.env);
    mockFetch((u) => doh(u, "10.0.0.1")!);
    const refused = await call("POST", `/api/app/forms/${ctx.form}/integrations`, { type: "webhook", url: "https://internal.example.com/hook" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ field: "url", error: expect.stringMatching(/private/) });
    expect((await call("POST", `/api/app/forms/${ctx.form}/integrations`, { type: "webhook", url: "http://localhost/x" })).status).toBe(400);

    mockFetch((u) => doh(u)!);
    const created = await call("POST", `/api/app/forms/${ctx.form}/integrations`, { type: "webhook", url: "https://hooks.example.com/in?token=abc", name: "CRM" });
    expect(created.status).toBe(201);
    const body = (await created.json()) as { signingSecret: string; integration: { id: string; display: Record<string, string>; signingSecretSet: boolean } };
    expect(body.signingSecret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(body.integration.display).toEqual({ host: "hooks.example.com" });
    const list = await (await call("GET", `/api/app/forms/${ctx.form}/integrations`)).text();
    expect(list).not.toContain("token=abc");
    expect(list).not.toContain(body.signingSecret);

    const rotated = (await (await call("POST", `/api/app/forms/${ctx.form}/integrations/${body.integration.id}/rotate-secret`)).json()) as { signingSecret: string };
    expect(rotated.signingSecret).not.toBe(body.signingSecret);
  });

  it("refuses other owners' forms and integrations", async () => {
    const ctx = setup();
    await addWebhook(ctx, "int_w", "https://hooks.example.com/in");
    const stranger = appFor(ctx.env, "usr_2");
    expect((await stranger("GET", `/api/app/forms/${ctx.form}/integrations`)).status).toBe(404);
    expect((await stranger("DELETE", `/api/app/forms/${ctx.form}/integrations/int_w`)).status).toBe(404);
    expect((await stranger("GET", `/api/app/forms/${ctx.form}/deliveries`)).status).toBe(404);
  });

  it("caps integrations per form, sends a test, lists the log and stops queued retries when switched off", async () => {
    const ctx = setup();
    const call = appFor(ctx.env);
    for (let i = 0; i < 5; i++) await addWebhook(ctx, `int_${i}`, `https://h${i}.example.com/in`);
    mockFetch((u) => doh(u) ?? new Response("nope", { status: 500 }));
    const sixth = await call("POST", `/api/app/forms/${ctx.form}/integrations`, { type: "slack", url: "https://hooks.slack.com/services/T0001ABCD/B0001ABCD/abcdefghijklmnopqrstuvwx" });
    expect(sixth.status).toBe(409);

    const test = (await (await call("POST", `/api/app/forms/${ctx.form}/integrations/int_0/test`)).json()) as { delivery: Record<string, unknown> };
    expect(test.delivery).toMatchObject({ status: "failed", responseCode: 500, submissionId: null, target: "h0.example.com" });
    expect(ctx.db.prepare(`SELECT failure_count FROM integrations WHERE id = 'int_0'`).get()).toEqual({ failure_count: 0 });

    insertSub(ctx.db, ctx.form, ctx.user, "sub_1", { a: "b" });
    await enqueueIntegrationDeliveries(ctx.env, pending(ctx));
    const off = await call("PATCH", `/api/app/forms/${ctx.form}/integrations/int_1`, { enabled: false });
    expect(((await off.json()) as { integration: { enabled: boolean } }).integration.enabled).toBe(false);
    expect(ctx.db.prepare(`SELECT status FROM deliveries WHERE integration_id = 'int_1' AND submission_id = 'sub_1'`).get()).toEqual({ status: "skipped" });

    const page = (await (await call("GET", `/api/app/forms/${ctx.form}/deliveries?integrationId=int_0`)).json()) as { items: { integrationId: string }[]; nextCursor: string | null };
    expect(page.items.length).toBe(2);
    expect(page.items.every((i) => i.integrationId === "int_0")).toBe(true);
    expect(page.nextCursor).toBeNull();

    expect((await call("DELETE", `/api/app/forms/${ctx.form}/integrations/int_0`)).status).toBe(200);
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM deliveries WHERE integration_id = 'int_0'`).get()).toEqual({ n: 0 });
  });

  it("re-enabling clears the failure state", async () => {
    const ctx = setup();
    await addWebhook(ctx, "int_w", "https://hooks.example.com/in", { enabled: false, reason: "It failed 50 times in a row.", failures: 50 });
    const r = await appFor(ctx.env)("PATCH", `/api/app/forms/${ctx.form}/integrations/int_w`, { enabled: true });
    expect(((await r.json()) as { integration: unknown }).integration).toMatchObject({ enabled: true, failureCount: 0, disabledReason: null });
  });
});
