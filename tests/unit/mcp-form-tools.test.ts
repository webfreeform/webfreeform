import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createApiKey } from "../../src/server/apikeys";
import type { ApiScope } from "../../src/server/app/features";
import type { Env, Job } from "../../src/server/env";
import { mcpRoutes } from "../../src/server/mcp/routes";
import { createD1, createKv, seedOwner } from "./helpers/d1";

const FORM_A = "frm_01JAAAAAAAAAAAAAAAAAAAAAAA";
const FORM_B = "frm_01JBBBBBBBBBBBBBBBBBBBBBBB";
const ALL: ApiScope[] = ["forms:read", "forms:write", "submissions:read", "submissions:write"];

function setup(environment = "test") {
  const { db, d1 } = createD1();
  const { kv } = createKv();
  const jobs: Job[] = [];
  const env = {
    DB: d1,
    CACHE: kv,
    JOBS: { send: async (j: Job) => void jobs.push(j) },
    ENVIRONMENT: environment,
    SECRET_KEY: "test-secret",
    APP_NAME: "WebfreeForm",
    API_HOST: "api.example.test",
    APP_ORIGIN: "https://app.example.test",
    MAIL_FROM: "n@x.test",
  } as unknown as Env;
  seedOwner(db, { user: "usr_a", form: FORM_A, email: "owner@example.test" });
  seedOwner(db, { user: "usr_b", form: FORM_B, email: "b@example.test" });
  // The account email is linked and verified at sign-up.
  db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, verified_at, created_at) VALUES ('adr_own', 'usr_a', 'owner@example.test', 1, 0)`).run();
  db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, created_at) VALUES ('adr_pending', 'usr_a', 'pending@example.test', 0)`).run();
  const app = new Hono<{ Bindings: Env }>().route("/mcp", mcpRoutes);
  const ctx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
  let n = 0;
  const rpc = async (key: string, method: string, params?: unknown) => {
    const res = await app.request(
      "https://api.example.test/mcp",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, ...(params === undefined ? {} : { params }) }),
      },
      env,
      ctx,
    );
    return (await res.json()) as { result?: any; error?: any };
  };
  const call = async (key: string, name: string, args: unknown = {}) => (await rpc(key, "tools/call", { name, arguments: args })).result;
  const key = async (scopes: ApiScope[] = ALL, formIds?: string[]) => (await createApiKey(env, { id: "usr_a", plan: "free" }, { name: "t", scopes, formIds })).key;
  return { db, env, jobs, rpc, call, key };
}

describe("MCP form set-up tools", () => {
  it("an agent can create a form, get its code and lock it to the site, with no dashboard", async () => {
    const { call, key, db } = setup();
    const k = await key();
    const made = await call(k, "create_form", { name: "Contact (example.com)", website: "example.com/contact" });
    expect(made.isError).toBeUndefined();
    const f = made.structuredContent.data;
    expect(f.form_id).toMatch(/^frm_/);
    expect(f.access_key).toMatch(/^[0-9a-f-]{36}$/);
    expect(f.submit_url).toBe("https://api.example.test/submit");
    expect(f.recipients).toEqual([{ email: "owner@example.test", verified: true, status: "verified", delivery: "to" }]);
    expect(made.structuredContent.next_steps.length).toBeGreaterThan(0);

    const code = (await call(k, "get_form_code", { form_id: f.form_id, framework: "react" })).structuredContent.data;
    expect(code.code).toContain(f.access_key);
    expect(code.code).toContain("https://api.example.test/submit");
    expect(code.code).toContain("botcheck");
    expect(code.notes.length).toBeGreaterThan(3);

    // Every example form ends with one visible nofollow credit; the JavaScript example has no markup to put it in.
    for (const framework of ["html", "react", "nextjs", "astro", "vue", "svelte", "javascript"]) {
      const { code: text } = (await call(k, "get_form_code", { form_id: f.form_id, framework })).structuredContent.data;
      const links = text.match(/<a [^>]*>/g) ?? [];
      expect(links, framework).toEqual(framework === "javascript" ? [] : ['<a href="https://webfreeform.com" target="_blank" rel="nofollow noopener">']);
      if (links.length) expect(text, framework).toMatch(/WebfreeForm<\/a><\/small><\/p>\n *<\/form>/);
    }
    expect(code.notes.join(" ")).toContain("Form by WebfreeForm");

    const upd = await call(k, "update_form", { form_id: f.form_id, allowed_domains: ["https://www.example.com/"], redirect_url: "https://example.com/thanks", default_subject: "New message" });
    expect(upd.isError).toBeUndefined();
    expect(upd.structuredContent.data.settings).toMatchObject({ allowed_domains: ["www.example.com"], redirect_url: "https://example.com/thanks", default_subject: "New message" });

    const paused = await call(k, "update_form", { form_id: f.form_id, paused: true });
    expect(paused.structuredContent.data.status).toBe("paused");
    expect((db.prepare(`SELECT COUNT(*) AS n FROM forms WHERE owner_id = 'usr_a'`).get() as { n: number }).n).toBe(2);
  });

  it("refusals come back as readable tool errors", async () => {
    const { call, key } = setup();
    const k = await key();
    await call(k, "create_form", { name: "Contact" });
    const dupe = await call(k, "create_form", { name: "contact" });
    expect(dupe.isError).toBe(true);
    expect(dupe.content[0].text).toMatch(/already have a form called/);
    const unverified = await call(k, "create_form", { name: "Other", recipient_emails: ["pending@example.test"] });
    expect(unverified.content[0].text).toMatch(/not verified yet/);
    expect(unverified.content[0].text).toContain("WebfreeForm has sent you a verification email at pending@example.test.");
    const unknown = await call(k, "create_form", { name: "Other", recipient_emails: ["nobody@example.test"] });
    expect(unknown.content[0].text).toMatch(/add_recipient_email/);
    const otherOwner = await call(k, "update_form", { form_id: FORM_B, name: "Mine now" });
    expect(otherOwner.isError).toBe(true);
    const badSlack = await call(k, "add_integration", { form_id: FORM_A, type: "slack", url: "https://example.com/hook" });
    expect(badSlack.isError).toBe(true);
  });

  it("forms:write is needed to change anything; a key limited to some forms can't create forms", async () => {
    const { call, key, rpc } = setup();
    const readOnly = await key(["forms:read", "submissions:read"]);
    const names = (await rpc(readOnly, "tools/list")).result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("get_form_code");
    expect(names).not.toContain("create_form");
    expect((await call(readOnly, "create_form", { name: "X" })).content[0].text).toMatch(/forms:write/);

    const limited = await key(ALL, [FORM_A]);
    expect((await call(limited, "create_form", { name: "X" })).content[0].text).toMatch(/limited to some forms/);
    expect((await call(limited, "get_form", { form_id: FORM_B })).isError).toBe(true);
    expect((await call(limited, "update_form", { form_id: FORM_A, name: "Renamed" })).isError).toBeUndefined();
  });

  it("a key limited to some forms only sees the email addresses those forms use", async () => {
    const { call, key, db } = setup();
    const emails = async (k: string) => (await call(k, "list_recipient_emails")).structuredContent.data.map((e: { email: string }) => e.email).sort();
    const limited = await key(ALL, [FORM_A]);
    expect(await emails(limited)).toEqual([]);
    db.prepare(`INSERT INTO form_recipients (form_id, address_id, created_at, delivery) VALUES (?, 'adr_own', 1, 'to')`).run(FORM_A);
    expect(await emails(limited)).toEqual(["owner@example.test"]);
    expect(await emails(await key())).toEqual(["owner@example.test", "pending@example.test"]);
  });

  it("adds a recipient (verification email sent) and a Slack integration", async () => {
    // "development" makes sendEmail write to dev_outbox instead of calling the Email binding.
    const { call, key, db } = setup("development");
    const k = await key();
    const add = await call(k, "add_recipient_email", { email: "sales@example.test" });
    expect(add.isError).toBeUndefined();
    expect(add.structuredContent.data.status).toBe("pending");
    expect(add.structuredContent.message_for_user).toBe("WebfreeForm has sent you a verification email at sales@example.test. You have to verify it to receive emails.");
    expect(add.structuredContent.next_step).toMatch(/word for word/);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM recipient_addresses WHERE email = 'sales@example.test'`).get() as { n: number }).n).toBe(1);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM dev_outbox WHERE to_email = 'sales@example.test'`).get() as { n: number }).n).toBe(1);
    const list = (await call(k, "list_recipient_emails")).structuredContent.data;
    expect(list.find((e: { email: string }) => e.email === "sales@example.test").status).toBe("pending");

    const slack = await call(k, "add_integration", { form_id: FORM_A, type: "slack", url: "https://hooks.slack.com/services/T0000000/B0000000/XXXXXXXXXXXXXXXXXXXXXXXX" });
    expect(slack.isError).toBeUndefined();
    expect(slack.structuredContent.data).toMatchObject({ type: "slack", enabled: true });
    const ints = (await call(k, "list_integrations", { form_id: FORM_A })).structuredContent.data;
    expect(ints).toHaveLength(1);
  });
});
