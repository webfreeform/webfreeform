import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Minimal D1 stand-in on Node's built-in SQLite, with every migration applied. Enough of the D1 API for the
 * server modules under test: prepare().bind().first/all/run and batch() (one transaction).
 * D1's limit of 100 bound values per query is enforced; its statement time limit is not.
 */
const MAX_BOUND = 100;
const MIGRATIONS = join(import.meta.dirname, "../../../migrations");

class Stmt {
  constructor(
    private db: DatabaseSync,
    readonly sql: string,
    private params: unknown[] = [],
  ) {}
  bind(...params: unknown[]) {
    if (params.length > MAX_BOUND) throw new Error(`D1_ERROR: too many SQL variables (${params.length} of ${MAX_BOUND})`);
    return new Stmt(this.db, this.sql, params);
  }
  private exec() {
    const st = this.db.prepare(this.sql);
    const rows = st.all(...(this.params as never[])) as Record<string, unknown>[];
    const changes = Number((this.db.prepare("SELECT changes() AS n").get() as { n: number }).n);
    return { rows: rows.map((r) => ({ ...r })), changes };
  }
  async first<T>(col?: string): Promise<T | null> {
    const { rows } = this.exec();
    const r = rows[0];
    if (!r) return null;
    return (col ? r[col] : r) as T;
  }
  async all<T>() {
    const { rows, changes } = this.exec();
    return { results: rows as T[], success: true, meta: { changes } };
  }
  async run() {
    return this.all();
  }
  runSync() {
    return this.exec();
  }
}

export function createD1() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
  }
  return { db, d1: wrapD1(db) };
}

/** The D1 API over any SQLite handle. */
export function wrapD1(db: DatabaseSync): D1Database {
  const d1 = {
    prepare: (sql: string) => new Stmt(db, sql),
    async batch(stmts: Stmt[]) {
      db.exec("BEGIN");
      try {
        const out = stmts.map((s) => {
          const { rows, changes } = s.runSync();
          return { results: rows, success: true, meta: { changes } };
        });
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return d1 as unknown as D1Database;
}

/** In-memory KV with the calls the server code uses. */
export function createKv() {
  const store = new Map<string, string>();
  const puts: { key: string; value: string; opts?: unknown }[] = [];
  const kv = {
    async get(k: string, type?: string) {
      const v = store.get(k);
      if (v === undefined) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(k: string, v: string, opts?: unknown) {
      store.set(k, v);
      puts.push({ key: k, value: v, opts });
    },
    async delete(k: string) {
      store.delete(k);
    },
  };
  return { store, puts, kv: kv as unknown as KVNamespace };
}

const DAY = 86_400_000;

/** Seed one owner with one form and one verified recipient. */
export function seedOwner(db: DatabaseSync, o: { user?: string; form?: string; plan?: string; email?: string; retentionDays?: number | null } = {}) {
  const user = o.user ?? "usr_1";
  const form = o.form ?? "frm_1";
  const iso = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO users (id, name, email, email_verified, created_at, updated_at, plan, role, status)
     VALUES (?, 'Owner', ?, 1, ?, ?, ?, 'user', 'active')`,
  ).run(user, o.email ?? `${user}@example.test`, iso, iso, o.plan ?? "free");
  db.prepare(
    `INSERT INTO forms (id, owner_id, access_key, name, retention_days, created_at, updated_at)
     SELECT ?1, ?2, ?3, CASE WHEN EXISTS (SELECT 1 FROM forms WHERE owner_id = ?2 AND name = 'F') THEN ?1 ELSE 'F' END, ?4, 0, 0`,
  ).run(form, user, crypto.randomUUID(), o.retentionDays ?? null);
  return { user, form };
}

export function insertSubmission(
  db: DatabaseSync,
  s: { id: string; form: string; owner: string; createdAt: number; spam?: boolean; expiresAt: number | null },
) {
  db.prepare(
    `INSERT INTO submissions (id, form_id, owner_id, created_at, expires_at, is_spam, fields) VALUES (?, ?, ?, ?, ?, ?, '{}')`,
  ).run(s.id, s.form, s.owner, s.createdAt, s.expiresAt, s.spam ? 1 : 0);
  // The form's badges move with it, as when the consumer stores one.
  db.prepare(`UPDATE forms SET ${s.spam ? "spam_count = spam_count" : "submission_count = submission_count"} + 1 WHERE id = ?`).run(s.form);
}

export { DAY };
