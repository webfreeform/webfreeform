import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createApiKey } from "../../src/server/apikeys";
import type { ApiScope } from "../../src/server/app/features";
import type { Env, Job } from "../../src/server/env";
import { mcpRoutes } from "../../src/server/mcp/routes";
import { TOOLS } from "../../src/server/mcp/tools";
import { hourKey } from "../../src/server/v1/auth";
import { openApiSpec } from "../../src/server/v1/openapi";
import { v1Routes } from "../../src/server/v1/routes";
import { idAt } from "../../src/server/ids";
import { createD1, createKv, seedOwner } from "./helpers/d1";

const FORM_A = "frm_01JAAAAAAAAAAAAAAAAAAAAAAA";
const FORM_A2 = "frm_01JAAAAAAAAAAAAAAAAAAAAAA2";
const FORM_B = "frm_01JBBBBBBBBBBBBBBBBBBBBBBB";
const sid = (n: number) => `sub_01J${String(n).padStart(23, "0")}`;
const ALL: ApiScope[] = ["submissions:read", "forms:read", "submissions:write"];

type RpcBody = { jsonrpc: "2.0"; id: string | number | null; result?: any; error?: { code: number; message: string } };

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
  const app = new Hono<{ Bindings: Env }>().route("/mcp", mcpRoutes).route("/v1", v1Routes);
  const waits: Promise<unknown>[] = [];
  const raw = async (path: string, init: RequestInit & { key?: string } = {}) => {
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
  let n = 0;
  /** POST one JSON-RPC request to /mcp. */
  const rpc = async (key: string | undefined, method: string, params?: unknown, headers: Record<string, string> = {}) => {
    const res = await raw("/mcp", {
      method: "POST",
      key,
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, ...(params === undefined ? {} : { params }) }),
    });
    return { res, body: (res.status === 202 ? null : await res.json()) as RpcBody };
  };
  const call = async (key: string, name: string, args?: unknown) => (await rpc(key, "tools/call", { name, arguments: args })).body.result;
  const key = async (scopes: ApiScope[] = ALL, owner = "usr_a", formIds?: string[]) =>
    (await createApiKey(env, { id: owner, plan: "free" }, { name: "t", scopes, formIds })).key;
  const sub = (id: string, form = FORM_A, owner = "usr_a", o: { spam?: boolean; fields?: object; createdAt?: number; email?: string } = {}) =>
    db
      .prepare(`INSERT INTO submissions (id, form_id, owner_id, created_at, is_spam, fields, email, user_agent, site_url) VALUES (?, ?, ?, ?, ?, ?, ?, 'UA', 'https://site.test/')`)
      .run(id, form, owner, o.createdAt ?? 1_700_000_000_000, o.spam ? 1 : 0, JSON.stringify(o.fields ?? { name: "Ann", message: "Hi" }), o.email ?? null);
  return { db, env, store, jobs, raw, rpc, call, key, sub };
}

describe("MCP transport and handshake", () => {
  it("initialize echoes a supported protocol version and offers tools", async () => {
    const { rpc, key } = setup();
    const k = await key();
    const { res, body } = await rpc(k, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/application\/json/);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(body).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "webfreeform" }, instructions: expect.any(String) },
    });
    const newer = await rpc(k, "initialize", { protocolVersion: "2099-01-01" });
    expect(newer.body.result.protocolVersion).toBe("2025-06-18");
  });
  it("notifications get 202 with no body; ping answers {}", async () => {
    const { raw, rpc, key } = setup();
    const k = await key();
    const res = await raw("/mcp", { method: "POST", key: k, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect((await rpc(k, "ping")).body).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });
  it("answers JSON-RPC errors: unknown method, bad JSON, invalid request, batches, unknown tool", async () => {
    const { raw, rpc, key } = setup();
    const k = await key();
    expect((await rpc(k, "resources/list")).body.error?.code).toBe(-32601);
    const post = (body: string) => raw("/mcp", { method: "POST", key: k, headers: { "Content-Type": "application/json" }, body });
    const bad = await post("{not json");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
    expect(await (await post(JSON.stringify({ id: 1, method: "ping" }))).json()).toMatchObject({ id: 1, error: { code: -32600 } });
    expect(await (await post(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]))).json()).toMatchObject({ error: { code: -32600 } });
    expect(await (await post(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: "x" }))).json()).toMatchObject({ id: 2, error: { code: -32602 } });
    expect((await rpc(k, "tools/call", { name: "drop_tables" })).body.error?.code).toBe(-32602);
    const wrongType = await raw("/mcp", { method: "POST", key: k, body: "x" });
    expect(wrongType.status).toBe(415);
    expect((await rpc(k, "ping", undefined, { "MCP-Protocol-Version": "1999-01-01" })).res.status).toBe(400);
    expect((await rpc(k, "ping", undefined, { "MCP-Protocol-Version": "2025-06-18" })).res.status).toBe(200);
  });
  it("GET and DELETE are 405 with Allow: POST", async () => {
    const { raw } = setup();
    for (const method of ["GET", "DELETE"]) {
      const res = await raw("/mcp", { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
    }
  });
});

describe("MCP authentication and limits", () => {
  it("is 401 with WWW-Authenticate without a valid Bearer key; cookies are never read", async () => {
    const { rpc } = setup();
    for (const k of [undefined, "nope"]) {
      const { res, body } = await rpc(k, "initialize", { protocolVersion: "2025-06-18" }, { Cookie: "wff_session=abc" });
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toMatch(/^Bearer/);
      expect(body.error?.message).toBeTruthy();
    }
  });
  it("revokes a key sent in the query string, on POST and on GET", async () => {
    const { raw, rpc, key } = setup();
    const k = await key();
    const leaked = await raw(`/mcp?key=${k}`, { method: "POST", key: k, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    expect(leaked.status).toBe(401);
    expect((await rpc(k, "ping")).res.status).toBe(401);
    const k2 = await key();
    expect((await raw(`/mcp?token=${k2}`, { method: "GET" })).status).toBe(401);
    expect((await rpc(k2, "ping")).res.status).toBe(401);
  });
  it("shares the /v1 burst and hourly limits, one count per POST", async () => {
    const { rpc, key, db, store } = setup();
    const k = await key();
    const ok = await rpc(k, "ping");
    expect(ok.res.headers.get("X-RateLimit-Limit")).toBe("1000");
    const id = (db.prepare(`SELECT id FROM api_keys`).get() as { id: string }).id;
    expect(store.get(hourKey(id, Date.now()))).toBe("1");
    store.set(hourKey(id, Date.now()), "1000");
    const over = await rpc(k, "ping");
    expect(over.res.status).toBe(429);
    expect(Number(over.res.headers.get("Retry-After"))).toBeGreaterThan(0);
    const limit = vi.fn(async () => ({ success: false }));
    const burst = setup({ RL_API_KEY: { limit } });
    expect((await burst.rpc(await burst.key(), "ping")).res.status).toBe(429);
  });
});

describe("MCP tools", () => {
  it("tools/list shows only the tools the key's scopes allow, each with a JSON Schema", async () => {
    const { rpc, key } = setup();
    const all = (await rpc(await key(), "tools/list")).body.result.tools as { name: string; description: string; inputSchema: { type: string } }[];
    expect(all.map((t) => t.name)).toEqual([
      "list_forms",
      "get_form",
      "get_form_code",
      "list_recipient_emails",
      "list_integrations",
      "list_submissions",
      "get_submission",
      "search_submissions",
      "create_submission",
    ]);
    for (const t of all) {
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.inputSchema.type).toBe("object");
    }
    const readOnly = (await rpc(await key(["submissions:read"]), "tools/list")).body.result.tools as { name: string }[];
    expect(readOnly.map((t) => t.name)).toEqual(["list_submissions", "get_submission", "search_submissions"]);
  });
  it("list_forms", async () => {
    const { call, key } = setup();
    const r = await call(await key(), "list_forms");
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.data.map((f: { form_id: string }) => f.form_id).sort()).toEqual([FORM_A, FORM_A2].sort());
    expect(JSON.parse(r.content[0].text)).toEqual(r.structuredContent);
    expect(r.content[0].type).toBe("text");
  });
  it("list_submissions pages, filters by date and leaves spam out unless asked", async () => {
    const { call, key, sub } = setup();
    const day = (d: number) => Date.UTC(2026, 11, d);
    const sid = (d: number) => `${idAt("sub", day(d))}${"0".repeat(16)}`; // real ids carry their time
    for (let i = 1; i <= 3; i++) sub(sid(i), FORM_A, "usr_a", { createdAt: day(i) });
    sub(sid(4), FORM_A, "usr_a", { spam: true, createdAt: day(4) });
    sub(sid(5), FORM_A2);
    const k = await key();
    const p1 = (await call(k, "list_submissions", { form_id: FORM_A, limit: 2 })).structuredContent;
    expect(p1.data.map((s: { id: string }) => s.id)).toEqual([sid(3), sid(2)]);
    expect(p1).toMatchObject({ has_more: true, next_cursor: sid(2) });
    const p2 = (await call(k, "list_submissions", { form_id: FORM_A, cursor: p1.next_cursor })).structuredContent;
    expect(p2.data.map((s: { id: string }) => s.id)).toEqual([sid(1)]);
    const withSpam = (await call(k, "list_submissions", { form_id: FORM_A, include_spam: true })).structuredContent;
    expect(withSpam.data.map((s: { id: string; is_spam: boolean }) => [s.id, s.is_spam])).toEqual([
      [sid(4), true],
      [sid(3), false],
      [sid(2), false],
      [sid(1), false],
    ]);
    const ranged = (await call(k, "list_submissions", { form_id: FORM_A, since: "2026-12-02", until: "2026-12-02T23:59:59Z" })).structuredContent;
    expect(ranged.data.map((s: { id: string }) => s.id)).toEqual([sid(2)]);
    const badDate = await call(k, "list_submissions", { form_id: FORM_A, since: "yesterday-ish" });
    expect(badDate.isError).toBe(true);
    expect(badDate.content[0].text).toMatch(/since/);
    const missing = await call(k, "list_submissions", {});
    expect(missing.isError).toBe(true);
  });
  it("get_submission", async () => {
    const { call, key, sub } = setup();
    sub(sid(1), FORM_A, "usr_a", { fields: { name: "Ann", n: 5 } });
    const r = await call(await key(), "get_submission", { id: sid(1) });
    expect(r.structuredContent.data).toMatchObject({ id: sid(1), form_id: FORM_A, fields: { name: "Ann", n: "5" }, attachments: [] });
    const nope = await call(await key(), "get_submission", { id: sid(9) });
    expect(nope).toMatchObject({ isError: true, content: [{ type: "text", text: "Submission not found." }] });
  });
  it("search_submissions matches fields, email and subject, bounded and escaped", async () => {
    const { call, key, sub } = setup();
    sub(sid(1), FORM_A, "usr_a", { fields: { name: "Grace Hopper", message: "Compilers" } });
    sub(sid(2), FORM_A, "usr_a", { fields: { name: "Ann" }, email: "ann@hopper.example" });
    sub(sid(3), FORM_A, "usr_a", { fields: { name: "Bob", message: "100% sure" } });
    sub(sid(4), FORM_B, "usr_b", { fields: { name: "Hopper elsewhere" } });
    const k = await key();
    const r = (await call(k, "search_submissions", { form_id: FORM_A, query: "HOPPER" })).structuredContent;
    expect(r.data.map((s: { id: string }) => s.id)).toEqual([sid(2), sid(1)]);
    expect(r.has_more).toBe(false);
    const pct = (await call(k, "search_submissions", { form_id: FORM_A, query: "0%" })).structuredContent;
    expect(pct.data.map((s: { id: string }) => s.id)).toEqual([sid(3)]);
    const tooLong = await call(k, "search_submissions", { form_id: FORM_A, query: "x".repeat(41) });
    expect(tooLong.isError).toBe(true);
    expect((await call(k, "search_submissions", { form_id: FORM_B, query: "Hopper" })).isError).toBe(true);
  });
  it("search_submissions scans 2,000 rows per call and points past the window to keep searching", async () => {
    const { call, key, sub, db } = setup();
    sub(sid(1), FORM_A, "usr_a", { fields: { name: "Needle" } });
    const ins = db.prepare(`INSERT INTO submissions (id, form_id, owner_id, created_at, is_spam, fields) VALUES (?, ?, 'usr_a', 0, 0, '{"name":"Hay"}')`);
    for (let i = 2; i <= 2001; i++) ins.run(sid(i), FORM_A);
    const k = await key();
    const first = (await call(k, "search_submissions", { form_id: FORM_A, query: "needle" })).structuredContent;
    expect(first).toEqual({ data: [], has_more: true, next_cursor: sid(2) });
    const second = (await call(k, "search_submissions", { form_id: FORM_A, query: "needle", cursor: first.next_cursor })).structuredContent;
    expect(second.data.map((s: { id: string }) => s.id)).toEqual([sid(1)]);
    expect(second.has_more).toBe(false);
  });
  it("create_submission goes through the /v1 pipeline (queued ingest, spam filter)", async () => {
    const { call, key, jobs } = setup();
    const r = await call(await key(), "create_submission", { form_id: FORM_A, fields: { name: "Ann", email: "ann@example.com", tags: ["a", "b"] }, subject: "From an assistant" });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.data).toMatchObject({ id: expect.stringMatching(/^sub_/), form_id: FORM_A });
    expect(jobs).toHaveLength(1);
    const s = (jobs[0] as Extract<Job, { t: "ingest" }>).submission;
    expect(s).toMatchObject({ source: "api", isSpam: false, subject: "From an assistant", email: "ann@example.com" });
    expect({ ...s.fields }).toEqual({ name: "Ann", email: "ann@example.com", tags: "a, b" });
    await call(await key(), "create_submission", { form_id: FORM_A, fields: { message: "cheap viagra here" } });
    expect((jobs[1] as Extract<Job, { t: "ingest" }>).submission.isSpam).toBe(true);
  });
  it("create_submission is refused without the submissions:write scope", async () => {
    const { call, key, jobs } = setup();
    const r = await call(await key(["submissions:read", "forms:read"]), "create_submission", { form_id: FORM_A, fields: { a: "b" } });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/submissions:write/);
    expect(jobs).toHaveLength(0);
  });
  it("list_forms is refused without forms:read", async () => {
    const { call, key } = setup();
    const r = await call(await key(["submissions:read"]), "list_forms");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/forms:read/);
  });
  it("a key limited to other forms never sees or writes this one", async () => {
    const { call, key, sub, jobs } = setup();
    sub(sid(1), FORM_A);
    sub(sid(2), FORM_A2);
    const k = await key(ALL, "usr_a", [FORM_A2]);
    expect((await call(k, "list_forms")).structuredContent.data.map((f: { form_id: string }) => f.form_id)).toEqual([FORM_A2]);
    for (const [tool, args] of [
      ["list_submissions", { form_id: FORM_A }],
      ["search_submissions", { form_id: FORM_A, query: "Ann" }],
      ["get_submission", { id: sid(1) }],
      ["create_submission", { form_id: FORM_A, fields: { a: "b" } }],
    ] as const) {
      const r = await call(k, tool, args);
      expect(r.isError, tool).toBe(true);
      expect(r.content[0].text).toMatch(/not found/);
    }
    expect(jobs).toHaveLength(0);
    expect((await call(k, "get_submission", { id: sid(2) })).isError).toBeUndefined();
  });
  it("hides internal errors from tool results", async () => {
    const { call, key, env } = setup();
    const k = await key();
    vi.spyOn(console, "error").mockImplementation(() => {});
    (env as { DB: unknown }).DB = new Proxy(env.DB, {
      get: (t, p) =>
        p === "prepare"
          ? (sql: string) => (/FROM forms\s+WHERE owner_id/.test(sql) ? { bind: () => ({ all: async () => { throw new Error("D1 secret detail"); } }) } : (t as D1Database).prepare(sql))
          : Reflect.get(t, p),
    });
    const r = await call(k, "list_forms");
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain("secret detail");
  });
  it("every tool's schema lists its required arguments as properties", () => {
    for (const t of TOOLS) {
      const schema = t.inputSchema as { properties: Record<string, unknown>; required?: string[] };
      for (const r of schema.required ?? []) expect(schema.properties[r], `${t.name}.${r}`).toBeDefined();
    }
  });
});

describe("GET /v1/openapi.json", () => {
  it("is public, cacheable, OpenAPI 3.1, and names the API host", async () => {
    const { raw } = setup();
    const res = await raw("/v1/openapi.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toMatch(/public, max-age=\d+/);
    const spec = (await res.json()) as { openapi: string; servers: { url: string }[] };
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.servers[0]!.url).toBe("https://api.example.test/v1");
  });
  it("describes every /v1 route", () => {
    const spec = openApiSpec();
    const routes = v1Routes.routes.filter((r) => r.method !== "ALL" && !r.path.includes("*") && r.path !== "/openapi.json");
    expect(routes.length).toBeGreaterThanOrEqual(4);
    for (const r of routes) {
      const path = r.path.replace(/:(\w+)/g, "{$1}");
      const item = (spec.paths as Record<string, Record<string, unknown>>)[path];
      expect(item, path).toBeDefined();
      expect(item![r.method.toLowerCase()], `${r.method} ${path}`).toBeDefined();
    }
  });
  it("every $ref resolves", () => {
    const spec = openApiSpec();
    const refs = JSON.stringify(spec).match(/"\$ref":"#\/[^"]+"/g) ?? [];
    for (const m of refs) {
      const parts = m.slice(9, -1).split("/").slice(1);
      let node: unknown = spec;
      for (const p of parts) node = (node as Record<string, unknown>)[p];
      expect(node, m).toBeDefined();
    }
  });
});
