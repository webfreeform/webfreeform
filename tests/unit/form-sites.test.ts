/** Which websites a form is used on: recording, the list on the form's page, and the site admin's Users page. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/server/env";
import { handleQueue } from "../../src/server/consumer";
import { allowSite, formSites, MAX_REFUSED_SITES, MAX_SITES, NEW_SITE_DAYS, recordSiteMessage, recordSiteRefusal, reviewSite, siteHost, siteKind } from "../../src/server/formSites";
import { purgeDeletedData } from "../../src/server/purge";
import { handleSubmit } from "../../src/server/submit";
import { createD1, createKv, DAY, seedOwner } from "./helpers/d1";

vi.mock("../../src/server/auth/session", async (orig) => ({
  ...(await orig<typeof import("../../src/server/auth/session")>()),
  getSessionState: async (req: Request, env: Env) => {
    const u = await env.DB.prepare(`SELECT id, email, name, plan, role FROM users WHERE id = ?1`)
      .bind(req.headers.get("x-test-user"))
      .first<{ id: string; email: string; name: string; plan: string; role: string }>();
    return u ? { session: { id: "ses", expiresAt: Date.now() + 1e6, user: u }, deletedAt: null } : null;
  },
}));
const { appApi } = await import("../../src/server/app/router");

const NOW = Date.UTC(2026, 11, 20, 12);

function setup() {
  const { db, d1 } = createD1();
  const { kv, store } = createKv();
  const sent: unknown[] = [];
  const env = {
    DB: d1,
    CACHE: kv,
    JOBS: { send: async (m: unknown) => void sent.push(m), sendBatch: async () => {} },
    ENVIRONMENT: "development",
    SECRET_KEY: "test-secret-key",
    APP_NAME: "WebfreeForm",
    MAIL_FROM: "n@notify.example.test",
    APP_ORIGIN: "https://app.example.test",
  } as unknown as Env;
  seedOwner(db, { user: "usr_a", form: "frm_1", email: "a@example.test" });
  seedOwner(db, { user: "usr_b", form: "frm_b", email: "b@example.test" });
  const key = (db.prepare(`SELECT access_key FROM forms WHERE id = 'frm_1'`).get() as { access_key: string }).access_key;
  const rows = () => db.prepare(`SELECT * FROM form_sites WHERE form_id = 'frm_1' ORDER BY host`).all() as Record<string, unknown>[];
  const msg = (siteUrl: string | null, at = NOW) => recordSiteMessage(env, { formId: "frm_1", ownerId: "usr_a", siteUrl, createdAt: at });
  const refuse = (siteUrl: string | null, at = NOW) => recordSiteRefusal(env, { formId: "frm_1", ownerId: "usr_a" }, siteUrl, "domain", at);
  const allow = (list: string[]) => db.prepare(`UPDATE forms SET allowed_domains = ? WHERE id = 'frm_1'`).run(JSON.stringify(list));
  return { db, env, store, sent, key, rows, msg, refuse, allow };
}
let t: ReturnType<typeof setup>;
beforeEach(() => void (t = setup()));

describe("hosts", () => {
  it("keeps the host only, and ignores values that aren't a web address", () => {
    expect(siteHost("https://Shop.Example.com:8443/cart?email=a@b.c")).toBe("shop.example.com");
    for (const v of ["null", "", null, "file:///x", "javascript:alert(1)", `https://${"a".repeat(60)}.${"b.".repeat(120)}com`]) expect(siteHost(v)).toBeNull();
  });
  it("tells the dashboard and test machines from public websites", () => {
    expect(siteKind("app.example.test", "app.example.test")).toBe("dashboard");
    for (const h of ["localhost", "127.0.0.1", "192.168.1.20", "10.0.0.4", "172.20.1.1", "mac.local", "[::1]"]) expect(siteKind(h, null)).toBe("test");
    for (const h of ["example.com", "172.40.1.1", "localhost.example.com"]) expect(siteKind(h, null)).toBe("site");
  });
});

describe("recording", () => {
  it("adds messages up per host and keeps first and last seen", async () => {
    await t.msg("https://a.example/contact", NOW - DAY);
    await t.msg("https://a.example", NOW);
    await t.msg("https://a.example", NOW - 2 * DAY); // delivered late: last seen must not go back
    await t.msg(null);
    expect(t.rows()).toEqual([expect.objectContaining({ host: "a.example", owner_id: "usr_a", messages: 3, turned_away: 0, last_at: NOW, last_message_at: NOW })]);
  });

  it("caps made-up hosts without pushing out sites that work", async () => {
    await t.msg("https://real.example", NOW - 300 * DAY);
    for (let i = 0; i < MAX_REFUSED_SITES + 5; i++) await t.refuse(`https://fake${i}.example`, NOW + i);
    expect(t.rows()).toHaveLength(MAX_REFUSED_SITES + 1);
    expect(t.rows().map((r) => r.host)).toContain("real.example");
    expect(t.rows().map((r) => r.host)).not.toContain("fake0.example");
    for (let i = 0; i < MAX_SITES + 5; i++) await t.msg(`https://m${i}.example`, NOW + i);
    expect(t.rows().filter((r) => r.messages)).toHaveLength(MAX_SITES);
  });

  it("the consumer counts a stored submission once, and leaves spam out", async () => {
    const s = { formId: "frm_1", ownerId: "usr_a", createdAt: NOW, isSpam: false, spamReason: null, email: null, senderName: null, subject: null, siteUrl: "https://a.example", ipHash: null, userAgent: null, country: null, fields: { message: "hello" } };
    const message = (id: string, over = {}) => ({ id, attempts: 1, body: { t: "ingest", submission: { ...s, id, ...over } }, ack() {}, retry() {} });
    const run = (m: unknown) => handleQueue({ queue: "wff-jobs", messages: [m] } as never, t.env);
    await run(message("sub_1"));
    await run(message("sub_1")); // redelivered
    await run(message("sub_2", { isSpam: true, spamReason: "keyword:x", siteUrl: "https://spam.example" }));
    expect(t.rows().map((r) => [r.host, r.messages])).toEqual([["a.example", 1]]);
  });
});

describe("/submit records the sites it turns away", () => {
  const post = async (body: Record<string, string>, origin = "https://other.example") => {
    const app = new Hono<{ Bindings: Env }>().post("/submit", handleSubmit);
    const res = await app.request("https://api.example.test/submit", { method: "POST", headers: { "content-type": "application/json", accept: "application/json", origin }, body: JSON.stringify({ access_key: t.key, message: "hi", ...body }) }, t.env);
    await new Promise((r) => setTimeout(r, 10));
    return res.status;
  };
  it("a domain that isn't allowed", async () => {
    t.allow(["good.example"]);
    expect(await post({})).toBe(403);
    expect(t.rows()).toEqual([expect.objectContaining({ host: "other.example", messages: 0, turned_away: 1, last_refusal: "domain" })]);
  });
  it("a paused form, but not a blocked one or a bot", async () => {
    t.db.prepare(`UPDATE forms SET status = 'paused' WHERE id = 'frm_1'`).run();
    expect(await post({ botcheck: "on" })).toBe(403);
    expect(t.rows()).toEqual([]);
    expect(await post({})).toBe(403);
    expect(t.rows()).toEqual([expect.objectContaining({ last_refusal: "paused" })]);
    t.db.prepare(`UPDATE forms SET status = 'blocked' WHERE id = 'frm_1'`).run();
    t.store.clear();
    await post({}, "https://third.example");
    expect(t.rows()).toHaveLength(1);
  });
  it("an accepted submission is left to the consumer", async () => {
    expect(await post({})).toBe(200);
    expect(t.sent).toHaveLength(1);
    expect(t.rows()).toEqual([]);
  });
});

describe("the list on the form's page", () => {
  const state = async (now = NOW) => Object.fromEntries((await formSites(t.env, "usr_a", "frm_1", now)).sites.map((s) => [s.host, s.state]));

  it("marks a second website as new until it is reviewed or gets old; test sites never are", async () => {
    await t.msg("https://first.example", NOW - 5 * DAY);
    await t.msg("http://localhost:3000", NOW - 4 * DAY);
    await t.msg("https://second.example", NOW - DAY);
    expect(await state()).toEqual({ "first.example": "ok", localhost: "ok", "second.example": "new" });
    expect(await state(NOW + NEW_SITE_DAYS * DAY)).toMatchObject({ "second.example": "ok" });
    await reviewSite(t.env, "usr_a", "frm_1", "second.example", NOW);
    expect(await state()).toMatchObject({ "second.example": "ok" });
  });

  it("allowing a turned-away site extends the list and drops the cached form", async () => {
    t.allow(["good.example"]);
    t.store.set(`key:${t.key}`, "{}");
    await t.refuse("https://shop.example");
    expect(await state()).toEqual({ "shop.example": "blocked" });
    expect((await formSites(t.env, "usr_a", "frm_1", NOW)).sites[0].refusal).toBe("domain");
    const after = await allowSite(t.env, "usr_a", "frm_1", "shop.example", NOW);
    expect(after.sites[0]).toMatchObject({ state: "ok", refusal: null });
    expect(t.db.prepare(`SELECT allowed_domains AS d FROM forms WHERE id = 'frm_1'`).get()).toEqual({ d: '["good.example","shop.example"]' });
    expect(t.store.has(`key:${t.key}`)).toBe(false);
  });

  it("never starts an allow-list, never adds a site that isn't listed, and stops at 20", async () => {
    await t.msg("https://a.example");
    await expect(allowSite(t.env, "usr_a", "frm_1", "a.example")).rejects.toMatchObject({ status: 409 });
    t.allow(["good.example"]);
    await expect(allowSite(t.env, "usr_a", "frm_1", "evil.example")).rejects.toMatchObject({ status: 404 });
    t.allow(Array.from({ length: 20 }, (_, i) => `d${i}.example`));
    await expect(allowSite(t.env, "usr_a", "frm_1", "a.example")).rejects.toMatchObject({ status: 400 });
  });

  it("shows a refusal only while it is the last thing that happened", async () => {
    await recordSiteRefusal(t.env, { formId: "frm_1", ownerId: "usr_a" }, "https://a.example", "captcha", NOW - 2);
    expect((await formSites(t.env, "usr_a", "frm_1", NOW)).sites[0].refusal).toBe("captcha");
    await t.msg("https://a.example", NOW - 1);
    expect((await formSites(t.env, "usr_a", "frm_1", NOW)).sites[0].refusal).toBeNull();
  });
});

describe("routes", () => {
  const call = (user: string, method: string, path: string, body?: unknown, ws?: string) =>
    appApi.request(`http://app.test${path}`, { method, headers: { "x-test-user": user, "x-requested-with": "fetch", accept: "application/json", "content-type": "application/json", ...(ws ? { "x-workspace-id": ws } : {}) }, body: body ? JSON.stringify(body) : undefined }, t.env);

  it("another account can't read or change a form's sites", async () => {
    await t.msg("https://a.example");
    expect((await call("usr_a", "GET", "/api/app/forms/frm_1/sites")).status).toBe(200);
    expect((await call("usr_b", "GET", "/api/app/forms/frm_1/sites")).status).toBe(404);
    expect((await call("usr_b", "POST", "/api/app/forms/frm_1/sites", { host: "a.example", action: "review" })).status).toBe(404);
    expect(t.rows()[0].reviewed_at).toBeNull();
  });

  it("a team member can look but not change", async () => {
    await t.msg("https://a.example");
    t.db.prepare(`UPDATE users SET plan = 'agency' WHERE id = 'usr_a'`).run();
    t.db.prepare(`INSERT INTO workspace_members (owner_id, user_id, role, created_at) VALUES ('usr_a', 'usr_b', 'member', 1)`).run();
    expect((await call("usr_b", "GET", "/api/app/forms/frm_1/sites", undefined, "usr_a")).status).toBe(200);
    expect((await call("usr_b", "POST", "/api/app/forms/frm_1/sites", { host: "a.example", action: "review" }, "usr_a")).status).toBe(403);
  });

  it("the Users page is for the site admin only, also for a team admin", async () => {
    t.db.prepare(`INSERT INTO workspace_members (owner_id, user_id, role, created_at) VALUES ('usr_a', 'usr_b', 'admin', 1)`).run();
    expect((await call("usr_b", "GET", "/api/app/admin/users")).status).toBe(404);
    t.db.prepare(`UPDATE users SET role = 'admin' WHERE id = 'usr_a'`).run();
    expect((await call("usr_b", "GET", "/api/app/admin/users", undefined, "usr_a")).status).toBe(404);
    seedOwner(t.db, { user: "usr_c", form: "frm_c" });
    seedOwner(t.db, { user: "usr_d", form: "frm_d" });
    await t.msg("https://a.example");
    await recordSiteRefusal(t.env, { formId: "frm_c", ownerId: "usr_c" }, "https://c.example", "paused", NOW);
    t.db.prepare(`UPDATE forms SET submission_count = 2 WHERE id = 'frm_d'`).run();
    const body = (await (await call("usr_a", "GET", "/api/app/admin/users")).json()) as { total: number; users: { id: string; stage: string; sites: string[] }[] };
    expect(body.total).toBe(4);
    expect(Object.fromEntries(body.users.map((u) => [u.id, [u.stage, ...u.sites]]))).toEqual({ usr_a: ["live", "a.example"], usr_b: ["none"], usr_c: ["refused", "c.example"], usr_d: ["testing"] });
  });
});

it("the purge removes a form's sites with the form", async () => {
  await t.msg("https://a.example");
  t.db.prepare(`UPDATE forms SET deleted_at = ? WHERE id = 'frm_1'`).run(NOW - 31 * DAY);
  await purgeDeletedData(t.env, NOW);
  expect(t.rows()).toEqual([]);
});

it("migration 0025 fills the table from stored submissions", () => {
  const add = (id: string, url: string | null, at: number, spam = 0) =>
    t.db.prepare(`INSERT INTO submissions (id, form_id, owner_id, created_at, is_spam, site_url, fields) VALUES (?, 'frm_1', 'usr_a', ?, ?, ?, '{}')`).run(id, at, spam, url);
  add("s1", "https://Shop.example:8443/cart/x", 10);
  add("s2", "https://shop.example", 20);
  add("s3", "http://localhost:3000", 30);
  add("s4", "https://spam.example", 40, 1);
  add("s5", null, 50);
  add("s6", "null", 60);
  add("s7", "https://user@evil.example/", 70);
  t.db.exec(`DROP TABLE form_sites`);
  t.db.exec(readFileSync(join(import.meta.dirname, "../../migrations/0025_form_sites.sql"), "utf8"));
  expect(t.rows().map((r) => [r.host, r.messages, r.first_at, r.last_at])).toEqual([["localhost", 1, 30, 30], ["shop.example", 2, 10, 20]]);
});
