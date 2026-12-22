import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { Env, Job, PendingSubmission } from "../../src/server/env";
import { uploadAppRoutes } from "../../src/server/app/routes/uploads";
import type { AppEnv } from "../../src/server/app/http";
import { handleSubmit } from "../../src/server/submit";
import { attachUploads, listSubmissionAttachments, parseAttachmentIds, purgeExpiredUploads } from "../../src/server/uploads";
import { uploadRoutes, contentDisposition } from "../../src/server/uploads/routes";
import { createD1, createKv, insertSubmission, seedOwner } from "./helpers/d1";

/** In-memory R2 with the calls the uploads module uses. */
function createR2() {
  const objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; contentType?: string }>();
  const r2 = {
    async put(key: string, value: Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) {
      objects.set(key, { bytes: new Uint8Array(value), contentType: opts?.httpMetadata?.contentType });
      return {};
    },
    async get(key: string) {
      const o = objects.get(key);
      if (!o) return null;
      return { size: o.bytes.byteLength, body: new Response(o.bytes).body };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
  };
  return { objects, r2: r2 as unknown as R2Bucket };
}

const KEY = "11111111-2222-4333-8444-555555555555";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PDF = new TextEncoder().encode("%PDF-1.7\nhello");

function setup(o: { uploads?: boolean; bucket?: boolean; plan?: string } = {}) {
  const { db, d1 } = createD1();
  const { kv } = createKv();
  const { objects, r2 } = createR2();
  const jobs: Job[] = [];
  const env = {
    DB: d1,
    CACHE: kv,
    ENVIRONMENT: "test",
    SECRET_KEY: "test-secret",
    APP_NAME: "WebfreeForm",
    UPLOADS: o.bucket === false ? undefined : r2,
    JOBS: { send: async (j: Job) => void jobs.push(j), sendBatch: async () => {} },
  } as unknown as Env;
  const { user, form } = seedOwner(db, { plan: o.plan });
  db.prepare(`UPDATE forms SET access_key = ?, uploads_enabled = ? WHERE id = ?`).run(KEY, o.uploads === false ? 0 : 1, form);
  const app = new Hono<{ Bindings: Env }>();
  app.post("/submit", handleSubmit);
  app.route("/", uploadRoutes);
  const call = (path: string, init?: RequestInit) => app.request(`https://api.example.test${path}`, init, env);
  return { db, env, objects, jobs, user, form, call };
}

const multipart = (fields: Record<string, string>, files: { name: string; field?: string; bytes: Uint8Array<ArrayBuffer>; type?: string }[]) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const f of files) fd.append(f.field ?? "file", new Blob([f.bytes], { type: f.type ?? "" }), f.name);
  return { method: "POST", body: fd, headers: { accept: "application/json" } } satisfies RequestInit;
};

async function getToken(call: ReturnType<typeof setup>["call"], file = "photo.png", size?: number) {
  const res = await call(`/upload?file=${encodeURIComponent(file)}&type=image/png&id=${KEY}${size !== undefined ? `&size=${size}` : ""}`);
  return { res, body: (await res.json()) as { success: boolean; url: string; key: string; fields: object; message?: string } };
}

describe("GET /upload", () => {
  it("issues a single-use URL in the Web3Forms shape", async () => {
    const { call, db } = setup();
    const { res, body } = await getToken(call, "photo.png", PNG.byteLength);
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ success: true, fields: {} });
    expect(body.url).toMatch(/^https:\/\/api\.example\.test\/upload\/[A-Za-z0-9_-]{43}$/);
    expect(body.key).toMatch(/^upl_[0-9A-Z]{26}$/);
    const row = db.prepare(`SELECT status, r2_key, upload_token_hash, expires_at FROM uploads WHERE id = ?`).get(body.key) as Record<string, unknown>;
    expect(row.status).toBe("pending");
    expect(row.r2_key).toMatch(/^f\/frm_1\/upl_/);
    expect(String(row.upload_token_hash)).toMatch(/^[0-9a-f]{64}$/); // only the hash is stored
    expect(body.url).not.toContain(String(row.upload_token_hash));
  });

  it("refuses forms without uploads, missing buckets, bad types and oversize declarations", async () => {
    expect((await getToken(setup({ uploads: false }).call)).res.status).toBe(403);
    expect((await getToken(setup({ bucket: false }).call)).res.status).toBe(403);
    const { call } = setup();
    expect((await getToken(call, "evil.exe")).res.status).toBe(400);
    expect((await getToken(call, "page.html")).res.status).toBe(400);
    expect((await getToken(call, "big.pdf", 11 * 1024 * 1024)).res.status).toBe(413);
    expect((await call(`/upload?file=a.png&id=not-a-key`)).status).toBe(400);
  });

  it("caps outstanding tokens per form per hour", async () => {
    const { call, db, form, user } = setup();
    const ins = db.prepare(
      `INSERT INTO uploads (id, form_id, owner_id, r2_key, filename, upload_token_hash, status, created_at) VALUES (?, ?, ?, 'k', 'f', 'h', 'pending', ?)`,
    );
    for (let i = 0; i < 100; i++) ins.run(`upl_${String(i).padStart(26, "0")}`, form, user, Date.now());
    expect((await getToken(call)).res.status).toBe(429);
  });
});

describe("POST /upload/:token", () => {
  it("stores the file once, sniffed, and counts the bytes", async () => {
    const { call, db, objects, user } = setup();
    const { body } = await getToken(call, "photo.png", PNG.byteLength);
    const fd = new FormData();
    fd.append("file", new Blob([PNG]), "whatever.bin");
    const res = await call(new URL(body.url).pathname, { method: "POST", body: fd });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, key: body.key, size: PNG.byteLength });
    const row = db.prepare(`SELECT status, sniffed_type, size_bytes, sha256 FROM uploads WHERE id = ?`).get(body.key) as Record<string, unknown>;
    expect(row).toMatchObject({ status: "uploaded", sniffed_type: "image/png", size_bytes: PNG.byteLength });
    expect(objects.get(`f/frm_1/${body.key}`)?.contentType).toBe("image/png");
    const usage = db.prepare(`SELECT upload_bytes FROM usage WHERE owner_id = ?`).get(user) as { upload_bytes: number };
    expect(usage.upload_bytes).toBe(PNG.byteLength);

    // Single use.
    const again = await call(new URL(body.url).pathname, { method: "POST", body: PNG });
    expect(again.status).toBe(410);
  });

  it("accepts a raw body too", async () => {
    const { call } = setup();
    const { body } = await getToken(call, "cv.pdf");
    const res = await call(new URL(body.url).pathname, { method: "POST", body: PDF, headers: { "content-type": "application/pdf" } });
    expect(res.status).toBe(200);
  });

  it("refuses more bytes than declared, and bytes that don't match the name", async () => {
    const { call, objects } = setup();
    const a = await getToken(call, "photo.png", 4);
    expect((await call(new URL(a.body.url).pathname, { method: "POST", body: PNG })).status).toBe(413);
    const b = await getToken(call, "photo.png");
    const res = await call(new URL(b.body.url).pathname, { method: "POST", body: new TextEncoder().encode("<html><script>x</script>") });
    expect(res.status).toBe(400);
    expect(objects.size).toBe(0);
  });

  it("refuses expired and unknown tokens", async () => {
    const { call, db } = setup();
    const { body } = await getToken(call);
    db.prepare(`UPDATE uploads SET created_at = created_at - 31 * 60000`).run();
    expect((await call(new URL(body.url).pathname, { method: "POST", body: PNG })).status).toBe(410);
    expect((await call(`/upload/${"a".repeat(43)}`, { method: "POST", body: PNG })).status).toBe(410);
    expect((await call(`/upload/short`, { method: "POST", body: PNG })).status).toBe(404);
  });
});

describe("/submit with files", () => {
  it("stores multipart files under generated keys and passes their ids to the consumer", async () => {
    const { call, jobs, objects, db } = setup();
    const res = await call("/submit", multipart({ access_key: KEY, name: "Ada" }, [{ name: "../../etc/photo.png", field: "photo", bytes: PNG }]));
    expect(res.status).toBe(200);
    const s = (jobs[0] as { submission: PendingSubmission }).submission;
    expect(s.uploadIds).toHaveLength(1);
    const id = s.uploadIds![0]!;
    expect(objects.has(`f/frm_1/${id}`)).toBe(true);
    const row = db.prepare(`SELECT filename, field_name, status FROM uploads WHERE id = ?`).get(id) as Record<string, unknown>;
    expect(row).toEqual({ filename: "photo.png", field_name: "photo", status: "uploaded" });
    expect(s.fields).toEqual({ name: "Ada" });
  });

  it("drops files when the form doesn't take them (as before uploads existed)", async () => {
    const { call, jobs, objects } = setup({ uploads: false });
    const res = await call("/submit", multipart({ access_key: KEY, name: "Ada" }, [{ name: "p.png", bytes: PNG }]));
    expect(res.status).toBe(200);
    expect((jobs[0] as { submission: PendingSubmission }).submission.uploadIds).toEqual([]);
    expect(objects.size).toBe(0);
  });

  it("enforces count, total size and type", async () => {
    const { call, jobs } = setup();
    const six = Array.from({ length: 6 }, (_, i) => ({ name: `p${i}.png`, bytes: PNG }));
    expect((await call("/submit", multipart({ access_key: KEY, a: "1" }, six))).status).toBe(400);
    const big = new Uint8Array(6 * 1024 * 1024);
    big.set(PNG);
    const two = [{ name: "a.png", bytes: big }, { name: "b.png", bytes: big }];
    expect((await call("/submit", multipart({ access_key: KEY, a: "1" }, two))).status).toBe(413);
    const exe = await call("/submit", multipart({ access_key: KEY, a: "1" }, [{ name: "cv.pdf", bytes: new Uint8Array([0x4d, 0x5a, 0, 0]) }]));
    expect(exe.status).toBe(400);
    expect(jobs).toHaveLength(0);
  });

  it("links files from the client uploader through the attachment field, once", async () => {
    const { call, jobs } = setup();
    const { body } = await getToken(call, "photo.png");
    await call(new URL(body.url).pathname, { method: "POST", body: PNG });
    const res = await call("/submit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ access_key: KEY, attachment: body.key, msg: "hi" }) });
    expect(res.status).toBe(200);
    const s = (jobs[0] as { submission: PendingSubmission }).submission;
    expect(s.uploadIds).toEqual([body.key]);
    expect(s.fields).toEqual({ msg: "hi" });
  });

  it("keeps the files of an accepted submission while the queue may still retry storing it", async () => {
    const { call, env, db, objects } = setup();
    const { body } = await getToken(call, "photo.png");
    await call(new URL(body.url).pathname, { method: "POST", body: PNG });
    await call("/submit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ access_key: KEY, attachment: body.key, msg: "hi" }) });
    await call("/submit", multipart({ access_key: KEY, name: "Ada" }, [{ name: "cv.pdf", bytes: PDF }]));
    expect((await purgeExpiredUploads(env, Date.now() + 15 * 3_600_000)).deleted).toBe(0); // the last retry comes after about 14 hours
    expect((await purgeExpiredUploads(env, Date.now() + 25 * 3_600_000)).deleted).toBe(2);
    expect(objects.size).toBe(0);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM uploads`).get()).toEqual({ n: 0 });
  });

  it("ignores attachment ids of other forms or not yet uploaded", async () => {
    const { call, jobs } = setup();
    const { body } = await getToken(call, "photo.png"); // never uploaded
    await call("/submit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ access_key: KEY, attachment: body.key, msg: "hi" }) });
    expect((jobs[0] as { submission: PendingSubmission }).submission.uploadIds).toEqual([]);
  });

  it("keeps an ordinary field called attachment", () => {
    expect(parseAttachmentIds("see my portfolio")).toBeNull();
    expect(parseAttachmentIds("upl_01JABCDEFGHJKMNPQRSTVWXYZ0, upl_01JABCDEFGHJKMNPQRSTVWXYZ0")).toEqual(["upl_01JABCDEFGHJKMNPQRSTVWXYZ0"]);
  });
});

describe("attach, list, download and purge", () => {
  async function stored() {
    const t = setup();
    const res = await t.call("/submit", multipart({ access_key: KEY, name: "Ada" }, [{ name: "photo.png", bytes: PNG }, { name: "cv.pdf", bytes: PDF }]));
    expect(res.status).toBe(200);
    const s = (t.jobs[0] as { submission: PendingSubmission }).submission;
    insertSubmission(t.db, { id: s.id, form: t.form, owner: t.user, createdAt: s.createdAt, expiresAt: null });
    await attachUploads(t.env, s);
    return { ...t, s };
  }

  it("attaches, then lists with signed links (mail) or the redirect route (dashboard)", async () => {
    const { env, s, db } = await stored();
    expect(db.prepare(`SELECT COUNT(*) AS n FROM uploads WHERE status = 'attached' AND expires_at IS NULL`).get()).toEqual({ n: 2 });
    const mail = await listSubmissionAttachments(env, s.id, "https://api.example.test");
    expect(mail).toHaveLength(2);
    expect(mail[0]!.downloadUrl).toMatch(/^https:\/\/api\.example\.test\/files\/frm_1\.upl_/);
    const app = await listSubmissionAttachments(env, s.id, null);
    expect(app[0]!.downloadUrl).toBe(`/api/app/forms/frm_1/submissions/${s.id}/files/${app[0]!.id}`);
    const files = await listSubmissionAttachments({ ...env, FILES_HOST: "files.example.net" } as Env, s.id, "https://api.example.test");
    expect(files[0]!.downloadUrl).toMatch(/^https:\/\/files\.example\.net\/files\//);
  });

  it("serves images inline and everything else as an attachment, with safe headers", async () => {
    const { env, s, call } = await stored();
    const all = await listSubmissionAttachments(env, s.id, "https://api.example.test");
    const png = all.find((x) => x.filename === "photo.png");
    const pdf = all.find((x) => x.filename === "cv.pdf");
    const a = await call(new URL(png!.downloadUrl).pathname);
    expect(a.status).toBe(200);
    expect(a.headers.get("content-type")).toBe("image/png");
    expect(a.headers.get("content-disposition")).toMatch(/^inline; filename="photo.png"/);
    expect(new Uint8Array(await a.arrayBuffer())).toEqual(PNG);
    const b = await call(new URL(pdf!.downloadUrl).pathname);
    expect(b.headers.get("content-type")).toBe("application/octet-stream");
    expect(b.headers.get("content-disposition")).toMatch(/^attachment; filename="cv.pdf"/);
    for (const r of [a, b]) {
      expect(r.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      expect(r.headers.get("cross-origin-resource-policy")).toBe("same-site");
    }
    expect((await call("/files/frm_1.upl_01JABCDEFGHJKMNPQRSTVWXYZ0.zzzz.mail.xxx")).status).toBe(404);
  });

  it("serves files only on the files host once one is configured", async () => {
    const { env, s, call } = await stored();
    (env as { API_HOST?: string }).API_HOST = "api.webfreeform.test";
    const [png] = await listSubmissionAttachments(env, s.id, "https://api.example.test");
    expect((await call(new URL(png!.downloadUrl).pathname)).status).toBe(404);
  });

  it("dashboard route redirects owners to a fresh 5-minute link and hides other tenants' files", async () => {
    const { env, s, user, db } = await stored();
    seedOwner(db, { user: "usr_2", form: "frm_2" });
    const [png] = await listSubmissionAttachments(env, s.id, null);
    const asUser = (id: string) => {
      const app = new Hono<AppEnv>();
      app.use("*", async (c, next) => {
        c.set("session", { user: { id } } as never);
        await next();
      });
      app.onError((err, c) => c.json({ ok: false, error: err.message }, (err as { status?: 404 }).status ?? 500));
      app.route("/", uploadAppRoutes);
      return app;
    };
    const ok = await asUser(user).request(`https://app.example.test${png!.downloadUrl}`, undefined, env);
    expect(ok.status).toBe(302);
    const loc = ok.headers.get("location")!;
    expect(loc).toMatch(/^https:\/\/app\.example\.test\/files\/frm_1\.upl_[0-9A-Z]{26}\.[0-9a-z]+\.app\./);
    const exp = parseInt(new URL(loc).pathname.split(".")[2]!, 36) * 1000;
    expect(exp - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    const other = await asUser("usr_2").request(`https://app.example.test${png!.downloadUrl}`, undefined, env);
    expect(other.status).toBe(404);
  });

  it("purges files of deleted submissions and abandoned uploads: R2 first, then rows", async () => {
    const { env, s, db, objects, call } = await stored();
    const { body } = await getToken(call, "photo.png"); // abandoned token
    expect(objects.size).toBe(2);
    expect((await purgeExpiredUploads(env)).deleted).toBe(0);
    db.prepare(`UPDATE uploads SET expires_at = 0 WHERE submission_id = ?`).run(s.id); // what retention.ts does
    expect((await purgeExpiredUploads(env)).deleted).toBe(2);
    expect(objects.size).toBe(0);
    expect(await listSubmissionAttachments(env, s.id, null)).toEqual([]);
    expect((await purgeExpiredUploads(env, Date.now() + 61 * 60_000)).deleted).toBe(1);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM uploads WHERE id = ?`).get(body.key)).toEqual({ n: 0 });
  });
});

describe("contentDisposition", () => {
  it("encodes non-ASCII names and never breaks the quoted fallback", () => {
    expect(contentDisposition("attachment", 'résumé "final".pdf')).toBe(
      `attachment; filename="r_sum_ _final_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22.pdf`,
    );
  });
});
