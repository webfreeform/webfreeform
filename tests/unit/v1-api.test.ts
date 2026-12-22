import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createApiKey, type ApiKeyAuth } from "../../src/server/apikeys";
import type { ApiScope } from "../../src/server/app/features";
import type { Env, Job } from "../../src/server/env";
import { newId } from "../../src/server/ids";
import { quotaKey } from "../../src/server/quota";
import { hourKey } from "../../src/server/v1/auth";
import { v1ListSubmissions, type ListQuery } from "../../src/server/v1/data";
import { looksLikeIp, normaliseFields } from "../../src/server/v1/create";
import { v1Routes } from "../../src/server/v1/routes";
import { createD1, createKv, seedOwner } from "./helpers/d1";

const FORM_A = "frm_01JAAAAAAAAAAAAAAAAAAAAAAA";
const FORM_A2 = "frm_01JAAAAAAAAAAAAAAAAAAAAAA2";
const FORM_B = "frm_01JBBBBBBBBBBBBBBBBBBBBBBB";
const sid = (n: number) => `sub_01J${String(n).padStart(23, "0")}`;

function setup(extra: Partial<Env> = {}) {
  const { db, d1 } = createD1();
  const { kv, store } = createKv();
  const jobs: Job[] = [];
  const env = {
    DB: d1,
    CACHE: kv,
    JOBS: { send: async (j: Job) => void jobs.push(j) },
    ENVIRONMENT: "test",
    SECRET_KEY: "test-secret",
    APP_NAME: "WebfreeForm",
    API_HOST: "api.example.test",
    ...extra,
  } as unknown as Env;
  seedOwner(db, { user: "usr_a", form: FORM_A });
  db.prepare(`INSERT INTO forms (id, owner_id, access_key, name, created_at, updated_at) VALUES (?, 'usr_a', ?, 'Second', 5, 5)`).run(FORM_A2, crypto.randomUUID());
  seedOwner(db, { user: "usr_b", form: FORM_B });
  const app = new Hono<{ Bindings: Env }>().route("/v1", v1Routes);
  const waits: Promise<unknown>[] = [];
  const call = async (path: string, init: RequestInit & { key?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.key) headers.set("Authorization", `Bearer ${init.key}`);
    const res = await app.request(`https://api.example.test${path}`, { ...init, headers }, env, {
      waitUntil: (p: Promise<unknown>) => void waits.push(p),
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext);
    await Promise.all(waits);
    return res;
  };
  const key = async (scopes: ApiScope[] = ["submissions:read", "forms:read", "submissions:write"], owner = "usr_a", formIds?: string[]) =>
    (await createApiKey(env, { id: owner, plan: "free" }, { name: "t", scopes, formIds })).key;
  const sub = (id: string, form = FORM_A, owner = "usr_a", o: { spam?: boolean; ip?: string | null; fields?: object; expiresAt?: number | null } = {}) =>
    db
      .prepare(`INSERT INTO submissions (id, form_id, owner_id, created_at, expires_at, is_spam, fields, ip_address, user_agent, site_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'UA', 'https://site.test/')`)
      .run(id, form, owner, 1_700_000_000_000, o.expiresAt ?? null, o.spam ? 1 : 0, JSON.stringify(o.fields ?? { name: "Ann", message: "Hi" }), o.ip ?? null);
  return { db, env, store, jobs, call, key, sub };
}

const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("/v1 authentication (T44, R-AUTH-8)", () => {
  it("needs a Bearer key and never reads cookies", async () => {
    const { call } = setup();
    for (const init of [{}, { headers: { Cookie: "wff_session=abc" } }, { headers: { Authorization: "Basic abc" } }, { headers: { Authorization: "Bearer nope" } }] as RequestInit[]) {
      const res = await call("/v1/forms", init);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: { code: "unauthorized" } });
      expect(res.headers.get("WWW-Authenticate")).toMatch(/^Bearer/);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
  });
  it("revokes a key sent in the query string, even alongside a valid header", async () => {
    const { call, key } = setup();
    const k = await key();
    const leaked = await call(`/v1/forms?api_key=${k}`, { key: k });
    expect(leaked.status).toBe(401);
    expect(((await leaked.json()) as { error: { message: string } }).error.message).toMatch(/revoked/);
    expect((await call("/v1/forms", { key: k })).status).toBe(401);
  });
  it("records last use (hashed IP) and counts the hour", async () => {
    const { call, key, db, store } = setup();
    const k = await key();
    const res = await call("/v1/forms", { key: k, headers: { "CF-Connecting-IP": "203.0.113.9" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-RateLimit-Limit")).toBe("1000");
    const row = db.prepare(`SELECT last_used_at, last_used_ip_hash FROM api_keys`).get() as { last_used_at: number; last_used_ip_hash: string };
    expect(row.last_used_at).toBeGreaterThan(0);
    expect(row.last_used_ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect([...store.entries()].find(([k]) => k.startsWith("api:h:"))?.[1]).toBe("1");
  });
});

describe("/v1 rate limits", () => {
  it("answers 429 with Retry-After when the burst limiter says no", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const { call, key } = setup({ RL_API_KEY: { limit } });
    const res = await call("/v1/forms", { key: await key() });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("10");
    expect(await res.json()).toMatchObject({ error: { code: "rate_limit_exceeded" } });
    expect(limit).toHaveBeenCalledWith({ key: expect.stringMatching(/^key_/) });
  });
  it("answers 429 once the hourly budget is used", async () => {
    const { call, key, db, store } = setup();
    const k = await key();
    const id = (db.prepare(`SELECT id FROM api_keys`).get() as { id: string }).id;
    store.set(hourKey(id, Date.now()), "1000");
    const res = await call("/v1/forms", { key: k });
    expect(res.status).toBe(429);
    const ra = Number(res.headers.get("Retry-After"));
    expect(ra).toBeGreaterThan(0);
    expect(ra).toBeLessThanOrEqual(3600);
  });
});

describe("GET /v1/forms", () => {
  it("lists only the key's workspace, in the Web3Forms shape", async () => {
    const { call, key, db } = setup();
    db.prepare(`UPDATE forms SET submission_count = 7 WHERE id = ?`).run(FORM_A);
    const body = (await (await call("/v1/forms", { key: await key() })).json()) as { data: { form_id: string }[] };
    expect(body.data.map((f) => f.form_id).sort()).toEqual([FORM_A, FORM_A2].sort());
    expect(body.data.find((f) => f.form_id === FORM_A)).toEqual({ form_id: FORM_A, form_name: "F", created_at: "1970-01-01T00:00:00.000Z", total_count: 7 });
  });
  it("respects the key's form list, deleted forms and the forms:read scope", async () => {
    const { call, key, db } = setup();
    const only = await key(["submissions:read", "forms:read"], "usr_a", [FORM_A2]);
    expect(((await (await call("/v1/forms", { key: only })).json()) as { data: { form_id: string }[] }).data.map((f) => f.form_id)).toEqual([FORM_A2]);
    db.prepare(`UPDATE forms SET deleted_at = 1 WHERE id = ?`).run(FORM_A2);
    expect(((await (await call("/v1/forms", { key: only })).json()) as { data: unknown[] }).data).toEqual([]);
    const noForms = await call("/v1/forms", { key: await key(["submissions:read"]) });
    expect(noForms.status).toBe(403);
    expect(await noForms.json()).toMatchObject({ error: { code: "forbidden" } });
  });
});

describe("GET /v1/submissions", () => {
  it("pages newest first with has_more and next_cursor, inbox only", async () => {
    const { call, key, sub } = setup();
    for (let i = 1; i <= 5; i++) sub(sid(i));
    sub(sid(6), FORM_A, "usr_a", { spam: true });
    sub(sid(7), FORM_A, "usr_a", { expiresAt: 1 }); // expired, not yet purged
    sub(sid(8), FORM_B, "usr_b");
    const k = await key();
    const p1 = (await (await call("/v1/submissions?limit=2", { key: k })).json()) as { data: { id: string }[]; has_more: boolean; next_cursor: string };
    expect(p1.data.map((s) => s.id)).toEqual([sid(5), sid(4)]);
    expect(p1).toMatchObject({ has_more: true, next_cursor: sid(4) });
    const p2 = (await (await call(`/v1/submissions?limit=10&cursor=${p1.next_cursor}`, { key: k })).json()) as { data: { id: string }[]; has_more: boolean; next_cursor: null };
    expect(p2.data.map((s) => s.id)).toEqual([sid(3), sid(2), sid(1)]);
    expect(p2).toMatchObject({ has_more: false, next_cursor: null });
  });
  it("with spam included (MCP), both folders come back as one list, newest first, across pages and since", async () => {
    const { db, env } = setup();
    const at = (min: number) => Date.UTC(2026, 11, 1, 12, min);
    const ids = [0, 1, 2, 3, 4].map((m) => newId("sub", at(m)));
    ids.forEach((id, i) =>
      db.prepare(`INSERT INTO submissions (id, form_id, owner_id, created_at, is_spam, fields) VALUES (?, ?, 'usr_a', ?, ?, '{"m":"hello"}')`).run(id, FORM_A, at(i), i % 2),
    );
    const apiKey = { ownerId: "usr_a", formIds: null, scopes: ["submissions:read"] } as unknown as ApiKeyAuth;
    const get = async (q: ListQuery) => {
      const r = await v1ListSubmissions(env, apiKey, q, "https://api.example.test");
      return { ids: r.data.map((s) => ids.indexOf(s.id)), next: r.next_cursor };
    };
    const first = await get({ includeSpam: true, limit: "3" });
    expect(first.ids).toEqual([4, 3, 2]);
    expect(await get({ includeSpam: true, limit: "3", cursor: first.next! })).toEqual({ ids: [1, 0], next: null });
    expect((await get({ includeSpam: true, since: at(3) })).ids).toEqual([4, 3]);
    expect((await get({ since: at(2), until: at(3) })).ids).toEqual([2]);
    expect((await get({ formId: FORM_A, includeSpam: true, q: "hello", until: at(3) })).ids).toEqual([3, 2, 1, 0]);
  });
  it("filters by form and refuses other tenants' forms with 404 (T55)", async () => {
    const { call, key, sub } = setup();
    sub(sid(1));
    sub(sid(2), FORM_A2);
    const k = await key();
    const own = (await (await call(`/v1/submissions?form_id=${FORM_A2}`, { key: k })).json()) as { data: { id: string }[] };
    expect(own.data.map((s) => s.id)).toEqual([sid(2)]);
    const other = await call(`/v1/submissions?form_id=${FORM_B}`, { key: k });
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({ error: { code: "not_found", message: "Form not found." } });
    const limited = await key(["submissions:read"], "usr_a", [FORM_A2]);
    expect((await call(`/v1/submissions?form_id=${FORM_A}`, { key: limited })).status).toBe(404);
    const all = (await (await call(`/v1/submissions`, { key: limited })).json()) as { data: { id: string }[] };
    expect(all.data.map((s) => s.id)).toEqual([sid(2)]);
  });
  it("validates limit and cursor", async () => {
    const { call, key } = setup();
    const k = await key();
    for (const q of ["limit=0", "limit=101", "limit=abc", "cursor=x"]) {
      const res = await call(`/v1/submissions?${q}`, { key: k });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "bad_request" } });
    }
  });
});

describe("GET /v1/submissions/:id", () => {
  it("returns the submission object, ip_address only when it was stored", async () => {
    const { call, key, sub } = setup();
    sub(sid(1), FORM_A, "usr_a", { ip: "198.51.100.4", fields: { name: "Ann", n: 5 } });
    sub(sid(2));
    const k = await key();
    const one = (await (await call(`/v1/submissions/${sid(1)}`, { key: k })).json()) as { data: unknown };
    expect(one.data).toEqual({
      id: sid(1),
      form_id: FORM_A,
      submitted_at: "2023-11-14T22:13:20.000Z",
      ip_address: "198.51.100.4",
      user_agent: "UA",
      site_url: "https://site.test/",
      fields: { name: "Ann", n: "5" },
      attachments: [],
      starred: false,
      archived: false,
      lead_status: null,
      source: null,
    });
    const two = (await (await call(`/v1/submissions/${sid(2)}`, { key: k })).json()) as { data: { ip_address: null } };
    expect(two.data.ip_address).toBeNull();
  });
  it("is 404, never 403, for other tenants and for forms outside the key", async () => {
    const { call, key, sub } = setup();
    sub(sid(1), FORM_B, "usr_b");
    sub(sid(2), FORM_A);
    expect((await call(`/v1/submissions/${sid(1)}`, { key: await key() })).status).toBe(404);
    expect((await call(`/v1/submissions/${sid(2)}`, { key: await key(["submissions:read"], "usr_a", [FORM_A2]) })).status).toBe(404);
    expect((await call(`/v1/submissions/garbage`, { key: await key() })).status).toBe(404);
  });
  it("lists attachments with signed API download links", async () => {
    const { call, key, sub, db } = setup();
    sub(sid(1));
    db.prepare(
      `INSERT INTO uploads (id, form_id, owner_id, submission_id, r2_key, filename, sniffed_type, size_bytes, upload_token_hash, status, created_at) VALUES ('upl_01J00000000000000000000001', ?, 'usr_a', ?, 'k', 'cv.pdf', 'application/pdf', 10, 'direct', 'attached', 0)`,
    ).run(FORM_A, sid(1));
    const body = (await (await call(`/v1/submissions/${sid(1)}`, { key: await key() })).json()) as { data: { attachments: { url: string }[] } };
    expect(body.data.attachments).toEqual([
      { id: "upl_01J00000000000000000000001", filename: "cv.pdf", size: 10, content_type: "application/pdf", url: expect.stringMatching(/^https:\/\/api\.example\.test\/files\/.+\.api\./) },
    ]);
  });
});

describe("POST /v1/submissions", () => {
  it("needs submissions:write", async () => {
    const { call, key } = setup();
    const res = await call("/v1/submissions", { ...post({ form_id: FORM_A, fields: { a: "b" } }), key: await key(["submissions:read"]) });
    expect(res.status).toBe(403);
  });
  it("queues an ingest job marked source 'api', with the same field rules as /submit", async () => {
    const { call, key, jobs } = setup();
    const res = await call("/v1/submissions", {
      ...post({
        form_id: FORM_A,
        fields: { name: "Ann\nLee", email: "ann@example.com", tags: ["a", "b"], n: 3, access_key: "x", botcheck: "", skip: null },
        subject: "Hello",
        replyto: "reply@example.com",
        metadata: { ip: "198.51.100.7", user_agent: "Server/1", site_url: "https://shop.example.com/checkout" },
      }),
      key: await key(),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: { id: string; form_id: string; submitted_at: string } };
    expect(body.data).toMatchObject({ id: expect.stringMatching(/^sub_/), form_id: FORM_A });
    expect(jobs).toHaveLength(1);
    const s = (jobs[0] as Extract<Job, { t: "ingest" }>).submission;
    expect(s).toMatchObject({
      id: body.data.id,
      source: "api",
      isSpam: false,
      email: "ann@example.com",
      senderName: "Ann Lee",
      subject: "Hello",
      replyTo: "reply@example.com",
      siteUrl: "https://shop.example.com/checkout",
      userAgent: "Server/1",
      ipAddress: null, // the form does not have "show visitor IP" on
      ipHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect({ ...s.fields }).toEqual({ name: "Ann\nLee", email: "ann@example.com", tags: "a, b", n: "3" });
  });
  it("stores the form's default subject with its {field:x} tokens filled", async () => {
    const { call, key, jobs, db } = setup();
    db.prepare(`UPDATE forms SET default_subject = 'Lead from {field:name}' WHERE id = ?`).run(FORM_A);
    await call("/v1/submissions", { ...post({ form_id: FORM_A, fields: { name: "Ann" } }), key: await key() });
    expect((jobs[0] as Extract<Job, { t: "ingest" }>).submission.subject).toBe("Lead from Ann");
  });
  it("applies the content filter and stores visitor IP only when the form allows it", async () => {
    const { call, key, jobs, db } = setup();
    db.prepare(`UPDATE forms SET show_visitor_ip = 1 WHERE id = ?`).run(FORM_A);
    await call("/v1/submissions", { ...post({ form_id: FORM_A, fields: { message: "cheap viagra here" }, metadata: { ip: "198.51.100.7" } }), key: await key() });
    const s = (jobs[0] as Extract<Job, { t: "ingest" }>).submission;
    expect(s.isSpam).toBe(true);
    expect(s.ipAddress).toBe("198.51.100.7");
  });
  it("refuses paused forms, other tenants' forms, and accounts over quota", async () => {
    const { call, key, db, store } = setup();
    const k = await key();
    expect((await call("/v1/submissions", { ...post({ form_id: FORM_B, fields: { a: "b" } }), key: k })).status).toBe(404);
    db.prepare(`UPDATE forms SET status = 'paused' WHERE id = ?`).run(FORM_A2);
    const paused = await call("/v1/submissions", { ...post({ form_id: FORM_A2, fields: { a: "b" } }), key: k });
    expect(paused.status).toBe(403);
    expect(await paused.json()).toMatchObject({ error: { code: "submission_rejected" } });
    // Over quota: the KV flag for this month plus a usage row at the limit.
    const month = new Date().toISOString().slice(0, 7);
    store.set(quotaKey("usr_a"), month);
    db.prepare(`INSERT INTO usage (owner_id, month, submissions, updated_at) VALUES ('usr_a', ?, 100000, 0)`).run(month);
    const over = await call("/v1/submissions", { ...post({ form_id: FORM_A, fields: { a: "b" } }), key: k });
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("Retry-After"))).toBeGreaterThan(0);
  });
  it("validates the body", async () => {
    const { call, key } = setup();
    const k = await key();
    const bad = async (init: RequestInit) => {
      const res = await call("/v1/submissions", { ...init, key: k });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      return (await res.json()) as { error: { code: string; message: string } };
    };
    expect((await bad({ method: "POST", body: "x" })).error.code).toBe("bad_request"); // no JSON content type
    expect((await bad({ method: "POST", headers: { "Content-Type": "application/json" }, body: "{" })).error.message).toMatch(/Invalid JSON/);
    expect((await bad(post({ form_id: FORM_A }))).error.message).toMatch(/^fields/);
    expect((await bad(post({ form_id: FORM_A, fields: {} }))).error.message).toMatch(/at least one field/);
    expect((await bad(post({ form_id: FORM_A, fields: { a: { nested: 1 } } }))).error.code).toBe("bad_request");
  });
  it("refuses attachments when the form does not accept files", async () => {
    const { call, key, jobs } = setup();
    const res = await call("/v1/submissions", {
      ...post({ form_id: FORM_A, fields: { a: "b" }, attachments: [{ filename: "a.txt", content: btoa("hello"), content_type: "text/plain" }] }),
      key: await key(),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/does not accept files/);
    expect(jobs).toHaveLength(0);
  });
  it("stores base64 attachments through the uploads module when the form accepts files", async () => {
    const put = vi.fn(async () => ({}));
    const { call, key, jobs, db } = setup({ UPLOADS: { put } as unknown as R2Bucket });
    db.prepare(`UPDATE forms SET uploads_enabled = 1 WHERE id = ?`).run(FORM_A);
    const res = await call("/v1/submissions", {
      ...post({ form_id: FORM_A, fields: { a: "b" }, attachments: [{ filename: "notes.txt", content: btoa("hello there"), content_type: "text/plain" }] }),
      key: await key(),
    });
    expect(res.status).toBe(201);
    expect(put).toHaveBeenCalledTimes(1);
    const s = (jobs[0] as Extract<Job, { t: "ingest" }>).submission;
    expect(s.uploadIds).toHaveLength(1);
    expect(db.prepare(`SELECT status, filename FROM uploads WHERE id = ?`).get(s.uploadIds![0]!)).toEqual({ status: "uploaded", filename: "notes.txt" });
    // Dangerous types are refused by the same sniffing as /submit.
    const html = await call("/v1/submissions", {
      ...post({ form_id: FORM_A, fields: { a: "b" }, attachments: [{ filename: "x.html", content: btoa("<script>") }] }),
      key: await key(),
    });
    expect(html.status).toBe(400);
  });
});

describe("errors and routing", () => {
  it("unknown paths are 404 in the v1 shape; internal errors never leak details", async () => {
    const { call, key, env } = setup();
    const k = await key();
    expect(await (await call("/v1/nope", { key: k })).json()).toEqual({ error: { code: "not_found", message: "Not found." } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    (env as { DB: unknown }).DB = new Proxy(env.DB, {
      get: (t, p) => (p === "prepare" ? (sql: string) => (/FROM forms/.test(sql) ? { bind: () => ({ all: async () => { throw new Error("D1 secret detail"); } }) } : (t as D1Database).prepare(sql)) : Reflect.get(t, p)),
    });
    const res = await call("/v1/forms", { key: k });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("secret detail");
    expect(JSON.parse(text)).toMatchObject({ error: { code: "server_error" } });
  });
});

describe("helpers", () => {
  it("looksLikeIp", () => {
    expect(looksLikeIp("203.0.113.1")).toBe(true);
    expect(looksLikeIp("2001:db8::1")).toBe(true);
    expect(looksLikeIp("999.1.1.1")).toBe(false);
    expect(looksLikeIp("evil.example")).toBe(false);
  });
  it("normaliseFields caps field count", () => {
    const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`f${i}`, "x"]));
    expect(() => normaliseFields(many)).toThrow(/Too many fields/);
  });
});
