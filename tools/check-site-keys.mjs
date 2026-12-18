#!/usr/bin/env node
// @ts-check
/**
 * Pre-deploy check: the access keys this site depends on must belong to forms that take messages.
 *
 * - The contact page's key (src/data/contactForm.mjs, or WFF_CONTACT_ACCESS_KEY): if its form is deleted,
 *   paused, blocked or missing, the deploy stops, because the new build would ship a contact form that turns
 *   every visitor away.
 * - Keys in WFF_WATCH_FORM_KEYS: problems are printed as warnings; they don't stop the deploy.
 *
 * Reads production D1 with the cf CLI (needs WFF_D1_ID and a Cloudflare token, as a deploy does). Without
 * WFF_D1_ID the check is skipped. WFF_SKIP_KEY_CHECK=true deploys anyway, for emergencies.
 *
 * Usage: node tools/check-site-keys.mjs
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { contactAccessKey } from "../src/data/contactForm.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const env = (/** @type {string} */ name) => (process.env[name] ?? "").trim();

if (env("WFF_SKIP_KEY_CHECK") === "true") {
  console.warn("check-site-keys: skipped (WFF_SKIP_KEY_CHECK=true).");
  process.exit(0);
}
const db = env("WFF_D1_ID");
if (!db) {
  console.log("check-site-keys: skipped (no WFF_D1_ID, so there is no production database to read).");
  process.exit(0);
}

/** @type {{ label: string, key: string, required: boolean }[]} */
const keys = [];
const contact = contactAccessKey({ contactKey: env("WFF_CONTACT_ACCESS_KEY"), siteHost: env("WFF_SITE_HOST") });
if (contact) keys.push({ label: "contact page", key: contact, required: true });
else console.warn("check-site-keys: this site has no contact form key (set WFF_CONTACT_ACCESS_KEY to check one).");
for (const part of env("WFF_WATCH_FORM_KEYS").split(/[,\n]/)) {
  const entry = part.trim();
  if (!entry) continue;
  const eq = entry.lastIndexOf("=");
  const key = (eq > 0 ? entry.slice(eq + 1) : entry).trim().toLowerCase();
  const label = eq > 0 ? entry.slice(0, eq).trim() : `${key.slice(0, 8)}…`;
  keys.push({ label, key, required: false });
}
if (!keys.length) process.exit(0);

let failed = false;
for (const k of keys) if (!KEY_RE.test(k.key)) report(k, "is not an access key");
const valid = keys.filter((k) => KEY_RE.test(k.key));
if (valid.length) {
  // Keys are validated as UUIDs above, so inlining them in the SQL is safe.
  const list = [...new Set(valid.map((k) => `'${k.key}'`))].join(",");
  const sql =
    "SELECT f.access_key, f.name, f.status, f.deleted_at, u.deleted_at AS owner_deleted_at " +
    `FROM forms f JOIN users u ON u.id = f.owner_id WHERE f.access_key IN (${list})`;
  const cf = join(ROOT, "node_modules/.bin/cf");
  let out;
  try {
    out = execFileSync(existsSync(cf) ? cf : "cf", ["d1", "query", db, "-q", "--sql", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const err = /** @type {{ stderr?: string, message?: string }} */ (e);
    console.error(`check-site-keys: could not read production D1: ${(err.stderr || err.message || "").trim().split("\n")[0]}`);
    console.error("Fix the Cloudflare token or network, or run with WFF_SKIP_KEY_CHECK=true to deploy without the check.");
    process.exit(1);
  }
  /** @type {{ access_key: string, name: string, status: string, deleted_at: number | null, owner_deleted_at: number | null }[]} */
  let rows;
  try {
    rows = JSON.parse(out)[0].results;
  } catch {
    console.error("check-site-keys: unexpected answer from cf d1 query.");
    process.exit(1);
  }
  const byKey = new Map(rows.map((r) => [r.access_key, r]));
  for (const k of valid) {
    const r = byKey.get(k.key);
    if (!r) report(k, "matches no form (deleted for good, or never created here)");
    else if (r.owner_deleted_at !== null) report(k, `belongs to "${r.name}", whose account is being deleted`);
    else if (r.deleted_at !== null) {
      const day = new Date(r.deleted_at).toISOString().slice(0, 10);
      report(k, `belongs to "${r.name}", which was deleted on ${day}. Restore it under Forms > Recently deleted`);
    } else if (r.status !== "active") report(k, `belongs to "${r.name}", which is ${r.status}`);
    else console.log(`check-site-keys: ${k.label} OK ("${r.name}").`);
  }
}
if (failed) {
  console.error("Deploy stopped: the contact page would turn every visitor away. Fix the form, or set WFF_CONTACT_ACCESS_KEY to a working key.");
  process.exit(1);
}

/**
 * @param {{ label: string, key: string, required: boolean }} k
 * @param {string} problem
 */
function report(k, problem) {
  const line = `check-site-keys: ${k.label} key ${k.key.slice(0, 8)}… ${problem}.`;
  if (k.required) {
    failed = true;
    console.error(line);
  } else console.warn(`${line} (warning only)`);
}
