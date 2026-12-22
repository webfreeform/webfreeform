/**
 * W1-C inbox upgrade: star, archive and read flags, filters, notes and their permissions, lead tracking, editing a
 * submission, JSON export, UTM/referrer capture through /submit, and the Insights aggregates.
 */
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { exportJson } from "../../src/server/app/csv";
import { getInsights } from "../../src/server/app/inbox";
import { listSubmissions } from "../../src/server/app/submissions";
import { handleQueue } from "../../src/server/consumer";
import type { Env, Job } from "../../src/server/env";
import { idAt, newId } from "../../src/server/ids";
import { RESERVED } from "../../src/server/parse";
import { sourceMetaFrom } from "../../src/server/source";
import { handleSubmit } from "../../src/server/submit";
import { createD1, createKv, seedOwner } from "./helpers/d1";

// Same session stand-in as team-router.test.ts: X-Test-User names the signed-in user.
vi.mock("../../src/server/auth/session", async (orig) => {
  const mod = await orig<typeof import("../../src/server/auth/session")>();
  return {
    ...mod,
    getSessionState: async (req: Request, env: Env) => {
      const id = req.headers.get("x-test-user");
      if (!id) return null;
      const u = await env.DB.prepare(`SELECT id, email, name, plan, deleted_at FROM users WHERE id = ?1`)
        .bind(id)
        .first<{ id: string; email: string; name: string; plan: string; deleted_at: number | null }>();
      if (!u) return null;
      return {
        session: { id: `ses_${id}`, expiresAt: Date.now() + 1e6, user: { id: u.id, email: u.email, name: u.name || null, plan: u.plan, role: "user" } },
        deletedAt: u.deleted_at,
      };
    },
  };
});

const { appApi } = await import("../../src/server/app/router");

const KEY = "11111111-2222-4333-8444-555555555555";
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0); // 1 Dec 2026, 12:00 UTC
const DAY = 86_400_000;

function setup() {
  const { db, d1 } = createD1();
  const { kv } = createKv();
  const jobs: Job[] = [];
  const env = {
    DB: d1,
    CACHE: kv,
    ENVIRONMENT: "development",
    SECRET_KEY: "test-secret-key",
    APP_NAME: "WebfreeForm",
    MAIL_FROM: "notifications@notify.example.test",
    JOBS: { send: async (j: Job) => void jobs.push(j), sendBatch: async () => {} },
  } as unknown as Env;
  seedOwner(db, { user: "usr_owner", form: "frm_owner", email: "owner@example.test" });
  seedOwner(db, { user: "usr_bob", form: "frm_bob", email: "bob@example.test" });
  seedOwner(db, { user: "usr_ann", form: "frm_ann", email: "ann@example.test" });
  db.prepare(`UPDATE forms SET access_key = ? WHERE id = 'frm_owner'`).run(KEY);
  db.prepare(`INSERT INTO workspace_members (owner_id, user_id, role, created_at) VALUES ('usr_owner', 'usr_bob', 'member', 1)`).run();
  db.prepare(`INSERT INTO workspace_members (owner_id, user_id, role, created_at) VALUES ('usr_owner', 'usr_ann', 'admin', 1)`).run();

  let n = 0;
  const add = (o: { fields?: Record<string, string>; at?: number; spam?: boolean; country?: string | null; source?: object | null; email?: string } = {}) => {
    const at = o.at ?? T0 + ++n * 1000;
    const id = newId("sub", at);
    db.prepare(
      `INSERT INTO submissions (id, form_id, owner_id, created_at, is_spam, email, country, source_meta, fields) VALUES (?, 'frm_owner', 'usr_owner', ?, ?, ?, ?, ?, ?)`,
    ).run(id, at, o.spam ? 1 : 0, o.email ?? null, o.country ?? null, o.source ? JSON.stringify(o.source) : null, JSON.stringify(o.fields ?? { name: "A", message: "hi" }));
    return id;
  };
  const call = async (user: string, method: string, path: string, body?: unknown) => {
    const headers: Record<string, string> = { "x-test-user": user, "x-requested-with": "fetch", accept: "application/json", "x-workspace-id": "usr_owner" };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await appApi.request(`http://app.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json, text, headers: res.headers };
  };
  const ids = async (query = "") =>
    ((await call("usr_owner", "GET", `/api/app/forms/frm_owner/submissions${query}`)).json.items as { id: string }[]).map((i) => i.id);
  return { db, env, jobs, add, call, ids };
}

describe("star, archive and read", () => {
  it("archived rows leave the default view and show in Archived; starred and unread views filter", async () => {
    const { add, call, ids } = setup();
    const a = add();
    const b = add();
    const c = add();
    const r = await call("usr_owner", "POST", "/api/app/forms/frm_owner/submissions/flags", { ids: [a], archived: true });
    expect(r.json).toMatchObject({ ok: true, changed: 1 });
    await call("usr_owner", "POST", "/api/app/forms/frm_owner/submissions/flags", { ids: [b], starred: true });
    await call("usr_owner", "POST", "/api/app/forms/frm_owner/submissions/flags", { ids: [c], read: true });
    expect(await ids()).toEqual([c, b]);
    expect(await ids("?show=archived")).toEqual([a]);
    expect(await ids("?show=starred")).toEqual([b]);
    expect(await ids("?show=unread")).toEqual([b]);
    const list = (await call("usr_owner", "GET", "/api/app/forms/frm_owner/submissions?show=starred")).json.items[0];
    expect(list).toMatchObject({ isStarred: true, archivedAt: null, leadStatus: null });
    await call("usr_owner", "POST", "/api/app/forms/frm_owner/submissions/flags", { ids: [a], archived: false });
    expect(await ids()).toEqual([c, b, a]);
  });

  it("archiving twice keeps the first time; another owner's ids change nothing", async () => {
    const { db, add, call } = setup();
    const a = add();
    await call("usr_owner", "POST", "/api/app/forms/frm_owner/submissions/flags", { ids: [a], archived: true });
    const first = (db.prepare(`SELECT archived_at FROM submissions WHERE id = ?`).get(a) as { archived_at: number }).archived_at;
    await call("usr_owner", "POST", "/api/app/forms/frm_owner/submissions/flags", { ids: [a], archived: true });
    expect(db.prepare(`SELECT archived_at FROM submissions WHERE id = ?`).get(a)).toEqual({ archived_at: first });
    const foreign = await call("usr_owner", "POST", "/api/app/forms/frm_bob/submissions/flags", { ids: [a], starred: true });
    expect(foreign.status).toBe(404);
  });

  it("bulk actions take the full 100 rows: flags, spam, export and delete", async () => {
    const { db, add, call } = setup();
    const all = Array.from({ length: 100 }, () => add());
    const path = "/api/app/forms/frm_owner/submissions";
    expect((await call("usr_owner", "POST", `${path}/flags`, { ids: all, starred: true })).json).toMatchObject({ ok: true, changed: 100 });
    expect((await call("usr_owner", "POST", `${path}/mark-spam`, { ids: all, spam: true })).json).toMatchObject({ ok: true, changed: 100 });
    const csv = await call("usr_owner", "GET", `/api/app/forms/frm_owner/export.csv?view=spam&ids=${all.join(",")}`);
    expect(csv.status).toBe(200);
    expect(csv.text.trim().split("\n")).toHaveLength(101);
    expect((await call("usr_owner", "POST", `${path}/delete`, { ids: all })).json).toMatchObject({ ok: true, deleted: 100 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM submissions`).get()).toEqual({ n: 0 });
  });

  it("members can't change flags; admins can", async () => {
    const { add, call } = setup();
    const a = add();
    expect((await call("usr_bob", "POST", "/api/app/forms/frm_owner/submissions/flags", { ids: [a], starred: true })).status).toBe(403);
    expect((await call("usr_ann", "POST", "/api/app/forms/frm_owner/submissions/flags", { ids: [a], starred: true })).status).toBe(200);
    expect((await call("usr_bob", "GET", "/api/app/forms/frm_owner/submissions?show=starred")).json.items).toHaveLength(1);
  });

  it("the Spam folder ignores the archive", async () => {
    const { add, call, ids } = setup();
    const s = add({ spam: true });
    await call("usr_owner", "POST", "/api/app/forms/frm_owner/submissions/flags", { ids: [s], archived: true });
    expect(await ids("?view=spam")).toEqual([s]);
  });
});

describe("filters", () => {
  it("date range is an id range and combines with search, field, lead and assignee", async () => {
    const { add, call, ids } = setup();
    const old = add({ at: T0 - 10 * DAY, fields: { name: "Old", plan: "pro" } });
    const mid = add({ at: T0 - 3 * DAY, fields: { name: "Mid", plan: "free trial" } });
    const now = add({ at: T0, fields: { name: "Now", plan: "pro yearly" } });
    expect(await ids(`?from=${T0 - 5 * DAY}`)).toEqual([now, mid]);
    expect(await ids(`?from=${T0 - 5 * DAY}&to=${T0}`)).toEqual([mid]);
    expect(await ids(`?to=${T0 - 3 * DAY + 1}`)).toEqual([mid, old]);
    expect(await ids(`?field=plan&fieldQ=pro`)).toEqual([now, old]);
    expect(await ids(`?field=plan&fieldQ=pro&from=${T0 - 5 * DAY}`)).toEqual([now]);
    expect(await ids(`?field=plan&fieldQ=pro&q=Old`)).toEqual([old]);
    expect(await ids(`?field=missing`)).toEqual([]);
    await call("usr_owner", "PATCH", `/api/app/forms/frm_owner/submissions/${mid}`, { leadStatus: "qualified", assigneeUserId: "usr_bob" });
    expect(await ids(`?lead=qualified`)).toEqual([mid]);
    expect(await ids(`?lead=none`)).toEqual([now, old]);
    expect(await ids(`?assignee=usr_bob`)).toEqual([mid]);
    expect(await ids(`?assignee=none`)).toEqual([now, old]);
  });

  it("LIKE wildcards in the field text are literal", async () => {
    const { add, ids } = setup();
    const a = add({ fields: { code: "50%" } });
    add({ fields: { code: "500" } });
    expect(await ids(`?field=code&fieldQ=${encodeURIComponent("0%")}`)).toEqual([a]);
  });

  it("filters scan a bounded window and offer to keep going", async () => {
    const { db, env } = setup();
    const insert = db.prepare(`INSERT INTO submissions (id, form_id, owner_id, created_at, is_spam, fields) VALUES (?, 'frm_owner', 'usr_owner', ?, 0, '{"a":"x"}')`);
    const starred = newId("sub", T0);
    db.prepare(`INSERT INTO submissions (id, form_id, owner_id, created_at, is_spam, is_starred, fields) VALUES (?, 'frm_owner', 'usr_owner', ?, 0, 1, '{}')`).run(starred, T0);
    for (let i = 1; i <= 2001; i++) insert.run(newId("sub", T0 + i * 1000), T0 + i * 1000);
    const page = await listSubmissions(env, "usr_owner", "frm_owner", { spam: false, show: "starred" });
    expect(page.items).toHaveLength(0);
    expect(page.searchWindowExhausted).toBe(true);
    const next = await listSubmissions(env, "usr_owner", "frm_owner", { spam: false, show: "starred", cursor: page.nextCursor! });
    expect(next.items.map((i) => i.id)).toEqual([starred]);
  });

  it("idAt sorts with real ids", () => {
    const at = T0 + 12345;
    const id = newId("sub", at);
    expect(idAt("sub", at) <= id).toBe(true);
    expect(idAt("sub", at + 1) > id).toBe(true);
    expect(idAt("sub", at) > newId("sub", at - 1)).toBe(true);
  });
});

describe("notes", () => {
  it("members add notes and delete only their own; owners and admins delete any", async () => {
    const { db, add, call } = setup();
    const a = add();
    const base = `/api/app/forms/frm_owner/submissions/${a}/notes`;
    const mine = await call("usr_bob", "POST", base, { body: "  Called back\r\nno answer  " });
    expect(mine.status).toBe(201);
    expect(mine.json.note).toMatchObject({ body: "Called back\nno answer", canDelete: true });
    const owners = await call("usr_owner", "POST", base, { body: "Owner note" });
    expect(owners.status).toBe(201);
    expect((await call("usr_bob", "DELETE", `${base}/${owners.json.note.id}`)).status).toBe(403);

    const detail = await call("usr_bob", "GET", `/api/app/forms/frm_owner/submissions/${a}`);
    // Both notes can land in the same millisecond, so compare them in a fixed order.
    const notes = detail.json.submission.notes.map((n: { body: string; canDelete: boolean; authorName: string }) => [n.body, n.canDelete, n.authorName]);
    expect(notes.sort()).toEqual([
      ["Called back\nno answer", true, "Owner"],
      ["Owner note", false, "Owner"],
    ]);

    expect((await call("usr_bob", "DELETE", `${base}/${mine.json.note.id}`)).status).toBe(200);
    expect((await call("usr_ann", "DELETE", `${base}/${owners.json.note.id}`)).status).toBe(200);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM submission_notes`).get()).toEqual({ n: 0 });
  });

  it("rejects empty and too-long notes, and notes on another workspace's submission", async () => {
    const { add, call } = setup();
    const a = add();
    const base = `/api/app/forms/frm_owner/submissions/${a}/notes`;
    expect((await call("usr_owner", "POST", base, { body: "   " })).status).toBe(400);
    expect((await call("usr_owner", "POST", base, { body: "x".repeat(2001) })).status).toBe(400);
    expect((await call("usr_owner", "POST", base, { body: "x".repeat(2000) })).status).toBe(201);
    expect((await call("usr_owner", "POST", `/api/app/forms/frm_bob/submissions/${a}/notes`, { body: "hi" })).status).toBe(404);
  });

  it("deleting a submission deletes its notes", async () => {
    const { db, add, call } = setup();
    const a = add();
    await call("usr_owner", "POST", `/api/app/forms/frm_owner/submissions/${a}/notes`, { body: "hi" });
    await call("usr_owner", "POST", "/api/app/forms/frm_owner/submissions/delete", { ids: [a] });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM submission_notes`).get()).toEqual({ n: 0 });
  });
});

describe("lead tracking", () => {
  it("admins set status, assignee and follow-up; members are read-only", async () => {
    const { add, call } = setup();
    const a = add();
    const url = `/api/app/forms/frm_owner/submissions/${a}`;
    expect((await call("usr_bob", "PATCH", url, { leadStatus: "won" })).status).toBe(403);
    expect((await call("usr_ann", "PATCH", url, { leadStatus: "contacted", assigneeUserId: "usr_bob", followUpAt: "2026-12-24" })).status).toBe(200);
    const d = (await call("usr_bob", "GET", url)).json.submission;
    expect(d).toMatchObject({ leadStatus: "contacted", assigneeUserId: "usr_bob", followUpAt: "2026-12-24" });
    // Only the keys sent change.
    await call("usr_owner", "PATCH", url, { followUpAt: null });
    expect((await call("usr_owner", "GET", url)).json.submission).toMatchObject({ leadStatus: "contacted", assigneeUserId: "usr_bob", followUpAt: null });
    expect((await call("usr_owner", "PATCH", url, { leadStatus: "maybe" })).status).toBe(400);
    expect((await call("usr_owner", "PATCH", url, { followUpAt: "2026-02-30" })).status).toBe(400);
    expect((await call("usr_owner", "PATCH", url, { assigneeUserId: "usr_stranger" })).status).toBe(400);
    expect((await call("usr_owner", "PATCH", url, { assigneeUserId: "usr_owner" })).status).toBe(200);
  });
});

describe("edit a submission", () => {
  it("changes values, sets edited_at, follows email and name, and notes the changed field names only", async () => {
    const { db, add, call } = setup();
    const a = add({ fields: { name: "Ann", email: "old@example.test", message: "secret plan" }, email: "old@example.test" });
    const url = `/api/app/forms/frm_owner/submissions/${a}`;
    const r = await call("usr_ann", "PATCH", url, { fields: { email: "new@example.test", message: "new words", name: "Ann" } });
    expect(r.status).toBe(200);
    expect(r.json.changedFields).toEqual(["email", "message"]);
    const row = db.prepare(`SELECT email, sender_name, edited_at, fields FROM submissions WHERE id = ?`).get(a) as Record<string, any>;
    expect(row.email).toBe("new@example.test");
    expect(row.edited_at).toBeGreaterThan(0);
    expect(JSON.parse(row.fields)).toEqual({ name: "Ann", email: "new@example.test", message: "new words" });
    const notes = (await call("usr_owner", "GET", url)).json.submission.notes;
    expect(notes).toHaveLength(1);
    expect(notes[0].body).toBe("Edited by Owner: email, message");
    expect(notes[0].body).not.toContain("new words");
  });

  it("refuses unknown fields, over-long values, members, and no-op edits add no note", async () => {
    const { db, add, call } = setup();
    const a = add({ fields: { message: "hi" } });
    const url = `/api/app/forms/frm_owner/submissions/${a}`;
    expect((await call("usr_owner", "PATCH", url, { fields: { other: "x" } })).status).toBe(400);
    expect((await call("usr_owner", "PATCH", url, { fields: { message: "x".repeat(10_001) } })).status).toBe(400);
    expect((await call("usr_bob", "PATCH", url, { fields: { message: "x" } })).status).toBe(403);
    expect((await call("usr_owner", "PATCH", url, { fields: { message: "hi" } })).json.changedFields).toEqual([]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM submission_notes`).get()).toEqual({ n: 0 });
    // Seven 9,999-character values fit; growing them past the 64,000-byte total does not.
    const big = add({ fields: Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`f${i}`, "a"])) });
    const fields = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`f${i}`, "b".repeat(9_999)]));
    expect((await call("usr_owner", "PATCH", `/api/app/forms/frm_owner/submissions/${big}`, { fields })).status).toBe(400);
  });
});

describe("JSON export", () => {
  it("exports values as stored with inbox state and source, sharing the CSV rules", async () => {
    const { env, add, call } = setup();
    const a = add({ fields: { name: "=cmd", message: "hi" }, source: { utm_source: "news" } });
    const b = add({ fields: { name: "B", message: "yo" } });
    await call("usr_owner", "POST", "/api/app/forms/frm_owner/submissions/flags", { ids: [a], starred: true });
    const res = await call("usr_owner", "GET", "/api/app/forms/frm_owner/export.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("content-disposition")).toMatch(/submissions-f-\d{4}-\d{2}-\d{2}\.json/);
    const body = JSON.parse(res.text);
    expect(body).toMatchObject({ folder: "inbox", count: 2, truncated: false });
    expect(body.submissions.map((s: { id: string }) => s.id)).toEqual([b, a]);
    expect(body.submissions[1]).toMatchObject({ starred: true, archived: false, lead_status: null, source: { utm_source: "news" }, fields: { name: "=cmd", message: "hi" } });

    const picked = await exportJson(env, "usr_owner", "frm_owner", false, { ids: [a], fields: ["message"] });
    const p = JSON.parse(picked.body);
    expect(p.submissions).toEqual([expect.objectContaining({ id: a, fields: { message: "hi" } })]);
  });

  it("counts toward the hourly export limit shared with CSV", async () => {
    const { add, call } = setup();
    add();
    for (let i = 0; i < 10; i++) expect((await call("usr_owner", "GET", "/api/app/forms/frm_owner/export.csv")).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await call("usr_owner", "GET", "/api/app/forms/frm_owner/export.json")).status).toBe(200);
    expect((await call("usr_owner", "GET", "/api/app/forms/frm_owner/export.json")).status).toBe(429);
  });
});

describe("UTM and referrer capture", () => {
  it("parses only the reserved names, caps lengths and keeps origin + path of http(s) referrers", () => {
    for (const k of ["_utm_source", "_utm_medium", "_utm_campaign", "_utm_term", "_utm_content", "_referrer"]) expect(RESERVED.has(k)).toBe(true);
    expect(sourceMetaFrom({ name: "x" })).toBeNull();
    expect(
      sourceMetaFrom({ _utm_source: " News\u202eletter ", _utm_campaign: "c".repeat(300), _referrer: "https://www.Example.com/a/b?email=x@y.z#top" }),
    ).toEqual({ utm_source: "News letter", utm_campaign: "c".repeat(100), referrer: "https://www.example.com/a/b", referrer_host: "example.com" });
    expect(sourceMetaFrom({ _referrer: "javascript:alert(1)" })).toBeNull();
  });

  it("a plain HTML form post stores the source and leaves the fields clean", async () => {
    const { db, env, jobs } = setup();
    const app = new Hono<{ Bindings: Env }>();
    app.post("/submit", handleSubmit);
    const body = new URLSearchParams({
      access_key: KEY,
      name: "Ann",
      message: "Hello",
      _utm_source: "google",
      _utm_medium: "cpc",
      _referrer: "https://google.com/search?q=private",
    });
    const res = await app.request(
      "https://api.example.test/submit",
      { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" } },
      env,
    );
    expect(res.status).toBe(200);
    expect(jobs).toHaveLength(1);
    const job = jobs[0] as Extract<Job, { t: "ingest" }>;
    expect(job.submission.fields).toEqual({ name: "Ann", message: "Hello" });
    await handleQueue({ messages: [{ body: job, attempts: 1, ack() {}, retry() {} }] } as unknown as MessageBatch<Job>, env);
    const row = db.prepare(`SELECT fields, source_meta FROM submissions WHERE id = ?`).get(job.submission.id) as { fields: string; source_meta: string };
    expect(JSON.parse(row.fields)).toEqual({ name: "Ann", message: "Hello" });
    expect(JSON.parse(row.source_meta)).toEqual({ utm_source: "google", utm_medium: "cpc", referrer: "https://google.com/search", referrer_host: "google.com" });
    const res2 = await appApi.request(
      `http://app.test/api/app/forms/frm_owner/submissions/${job.submission.id}`,
      { headers: { "x-test-user": "usr_owner", "x-requested-with": "fetch", accept: "application/json" } },
      env,
    );
    const detail = (await res2.json()) as { submission: { source: unknown } };
    expect(detail.submission.source).toMatchObject({ utm_source: "google", referrer_host: "google.com" });
  });
});

describe("insights", () => {
  it("counts per local day for 30 days, top countries and sources, spam apart", async () => {
    const { env, add } = setup();
    const now = T0;
    add({ at: now - 1000, country: "GB", source: { utm_source: "Google" } });
    add({ at: now - 2000, country: "GB", source: { referrer: "https://news.test/x", referrer_host: "news.test" } });
    add({ at: now - DAY, country: "US", source: { utm_source: "google" } });
    add({ at: now - 2 * DAY, country: "XX" });
    add({ at: now - 40 * DAY, country: "FR" }); // outside the window
    add({ at: now - 1000, spam: true });
    const r = await getInsights(env, "usr_owner", "frm_owner", 0, now);
    expect(r.days).toHaveLength(30);
    expect(r.days.at(-1)).toEqual({ date: "2026-12-01", clean: 2, spam: 1 });
    expect(r.days.at(-2)).toEqual({ date: "2026-11-30", clean: 1, spam: 0 });
    expect(r.days[0]!.date).toBe("2026-11-02");
    expect(r.totals).toEqual({ clean: 4, spam: 1 });
    expect(r.countries).toEqual([
      { country: "GB", count: 2 },
      { country: "US", count: 1 },
    ]);
    expect(r.sources).toEqual([
      { source: "google", count: 2 },
      { source: "news.test", count: 1 },
    ]);
    expect(r.direct).toBe(1);
    expect(r.capped).toBe(false);
  });

  it("buckets by the caller's time zone and is readable by members over the API", async () => {
    const { env, add, call } = setup();
    // 23:30 UTC on 30 Nov is already 1 Dec in UTC+1.
    add({ at: Date.UTC(2026, 10, 30, 23, 30) });
    const r = await getInsights(env, "usr_owner", "frm_owner", 60, Date.UTC(2026, 11, 1, 12));
    expect(r.days.at(-1)).toMatchObject({ date: "2026-12-01", clean: 1 });
    const api = await call("usr_bob", "GET", "/api/app/forms/frm_owner/insights?tz=60");
    expect(api.status).toBe(200);
    expect(api.json.insights.days).toHaveLength(30);
    expect((await call("usr_owner", "GET", "/api/app/forms/frm_bob/insights")).status).toBe(404);
  });
});
