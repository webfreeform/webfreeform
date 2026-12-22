import { describe, expect, it } from "vitest";
import { DEFAULT_PREFERENCES, getPreferences, listSuppressions, restoreAccount, updatePreferences } from "../../src/server/app/account";
import { DELETION_GRACE_MS, inDeletionGrace } from "../../src/server/auth/session";
import { inviteEmail } from "../../src/server/email/templates/invite";
import { monthLabel, monthlyReportEmail } from "../../src/server/email/templates/monthlyReport";
import type { Env } from "../../src/server/env";
import { GRACE_PERIOD_DAYS } from "../../src/server/purge";
import { localMonth, previousMonth, REPORTS_PER_RUN, reportDue, runMonthlyReports } from "../../src/server/reports";
import { createD1, createKv, seedOwner } from "./helpers/d1";

function setup(envExtra: Record<string, unknown> = {}) {
  const { db, d1 } = createD1();
  const { kv } = createKv();
  const env = {
    DB: d1,
    CACHE: kv,
    ENVIRONMENT: "development",
    SECRET_KEY: "test-secret-key",
    APP_NAME: "WebfreeForm",
    MAIL_FROM: "notifications@notify.example.test",
    ...envExtra,
  } as unknown as Env;
  return { db, env };
}
const outbox = (db: ReturnType<typeof setup>["db"]) =>
  db.prepare(`SELECT to_email, subject, text_body, html_body FROM dev_outbox ORDER BY id`).all() as { to_email: string; subject: string; text_body: string; html_body: string }[];

describe("preferences", () => {
  it("defaults to reports and alerts on, UTC; partial updates keep the other values", async () => {
    const { env } = setup();
    expect(await getPreferences(env, "usr_x")).toEqual(DEFAULT_PREFERENCES);
    expect(await updatePreferences(env, "usr_x", { monthlyReport: false })).toEqual({ timezone: null, monthlyReport: false, quotaAlerts: true });
    expect(await updatePreferences(env, "usr_x", { timezone: "Asia/Kolkata" })).toEqual({ timezone: "Asia/Kolkata", monthlyReport: false, quotaAlerts: true });
    expect(await updatePreferences(env, "usr_x", { timezone: null, quotaAlerts: false })).toEqual({ timezone: null, monthlyReport: false, quotaAlerts: false });
  });
});

describe("account deletion grace", () => {
  it("uses the same 30 days as the purge job", () => {
    expect(DELETION_GRACE_MS).toBe(GRACE_PERIOD_DAYS * 86_400_000);
    const now = Date.now();
    expect(inDeletionGrace(now - 29 * 86_400_000, now)).toBe(true);
    expect(inDeletionGrace(now - 30 * 86_400_000, now)).toBe(false);
  });

  it("restore clears deleted_at inside the grace period and is a no-op when nothing is pending", async () => {
    const { db, env } = setup();
    seedOwner(db, { user: "usr_a", form: "frm_a" });
    db.prepare(`UPDATE users SET deleted_at = ? WHERE id = 'usr_a'`).run(Date.now() - 86_400_000);
    await restoreAccount(env, "usr_a");
    expect(db.prepare(`SELECT deleted_at FROM users`).get()).toEqual({ deleted_at: null });
    await restoreAccount(env, "usr_a");
    db.prepare(`UPDATE users SET deleted_at = ? WHERE id = 'usr_a'`).run(Date.now() - 31 * 86_400_000);
    await expect(restoreAccount(env, "usr_a")).rejects.toMatchObject({ status: 410 });
  });
});

describe("suppression list", () => {
  it("shows only addresses the owner already holds, with the reason", async () => {
    const { db, env } = setup();
    seedOwner(db, { user: "usr_a", form: "frm_a" });
    seedOwner(db, { user: "usr_b", form: "frm_b" });
    const addr = db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, verified_at, created_at, unsubscribed_at, bounced_at, complained_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?)`);
    addr.run("adr_1", "usr_a", "unsub@example.test", 10, null, null);
    addr.run("adr_2", "usr_a", "bounce@example.test", null, 20, null);
    addr.run("adr_3", "usr_a", "ok@example.test", null, null, null);
    addr.run("adr_4", "usr_a", "global@example.test", null, null, null);
    addr.run("adr_5", "usr_b", "other@example.test", 5, null, null); // another tenant
    // Added but never verified: its platform-wide suppression stays hidden (security review).
    db.prepare(`INSERT INTO recipient_addresses (id, owner_id, email, created_at) VALUES ('adr_6', 'usr_a', 'probe@example.test', 1)`).run();
    db.prepare(`INSERT INTO suppressions (email, reason, created_at) VALUES ('global@example.test', 'complaint', 40), ('stranger@example.test', 'hard_bounce', 50), ('probe@example.test', 'complaint', 55)`).run();
    // An autoresponse skipped because the visitor blocked them (address from the owner's own submission).
    db.prepare(`INSERT INTO submissions (id, form_id, owner_id, created_at, fields, email) VALUES ('sub_1', 'frm_a', 'usr_a', 60, '{}', 'visitor@example.test')`).run();
    db.prepare(
      `INSERT INTO autoresponder_sends (id, form_id, owner_id, submission_id, email_hash, status, reason, created_at) VALUES ('ars_1', 'frm_a', 'usr_a', 'sub_1', 'h', 'skipped', 'suppressed', 70), ('ars_2', 'frm_a', 'usr_a', 'sub_1x', 'h', 'skipped', 'cap:form', 80)`,
    ).run();

    const list = await listSuppressions(env, "usr_a");
    expect(list).toEqual([
      { email: "visitor@example.test", reason: "autoresponder_blocked", formId: "frm_a", since: 70 },
      { email: "global@example.test", reason: "complained", formId: null, since: 40 },
      { email: "bounce@example.test", reason: "bounced", formId: null, since: 20 },
      { email: "unsub@example.test", reason: "unsubscribed", formId: null, since: 10 },
    ]);
    expect(JSON.stringify(list)).not.toContain("stranger@example.test");
    expect(JSON.stringify(list)).not.toContain("other@example.test");
    expect(JSON.stringify(list)).not.toContain("probe@example.test");
  });
});

describe("monthly reports", () => {
  const DEC_2 = Date.UTC(2026, 11, 2, 9, 0, 0);

  it("works out the period and when it is due in the owner's time zone", () => {
    expect(previousMonth(Date.UTC(2026, 0, 1))).toBe("2025-12");
    expect(previousMonth(DEC_2)).toBe("2026-11");
    const justAfterUtc = Date.UTC(2026, 11, 1, 2, 0, 0); // 1 Dec 02:00 UTC = 30 Nov 21:00 in New York
    expect(localMonth(justAfterUtc, "America/New_York")).toBe("2026-11");
    expect(reportDue(justAfterUtc, "America/New_York", "2026-11")).toBe(false);
    expect(reportDue(justAfterUtc, null, "2026-11")).toBe(true);
    expect(reportDue(justAfterUtc, "Not/AZone", "2026-11")).toBe(true);
    expect(monthLabel("2026-11")).toBe("November 2026");
  });

  it("sends one report per owner per month, honours the opt-out, and skips deleted or form-less accounts", async () => {
    const { db, env } = setup({ APP_ORIGIN: "https://app.example.test" });
    for (const [id, email] of [
      ["usr_a", "a@example.test"],
      ["usr_b", "b@example.test"],
      ["usr_c", "c@example.test"],
      ["usr_d", "d@example.test"],
    ]) {
      seedOwner(db, { user: id, form: `frm_${id}`, email });
    }
    db.prepare(`INSERT INTO usage (owner_id, month, submissions, spam_submissions, emails_sent, updated_at) VALUES ('usr_a', '2026-11', 42, 7, 40, 0), ('usr_a', '2026-10', 30, 0, 0, 0)`).run();
    db.prepare(`INSERT INTO user_preferences (user_id, monthly_report, updated_at) VALUES ('usr_b', 0, 0)`).run();
    db.prepare(`UPDATE users SET deleted_at = 1 WHERE id = 'usr_c'`).run();
    db.prepare(`UPDATE forms SET deleted_at = 1 WHERE owner_id = 'usr_d'`).run();

    expect(await runMonthlyReports(env, DEC_2)).toEqual({ sent: 1 });
    const mails = outbox(db);
    expect(mails.map((m) => [m.to_email, m.subject])).toEqual([["a@example.test", "Your WebfreeForm report for November 2026"]]);
    expect(mails[0]!.text_body).toContain("In November 2026 your forms received 42 submissions. That's 12 more than in October.");
    expect(mails[0]!.text_body).toContain("7 spam messages");
    expect(mails[0]!.text_body).toContain("https://app.example.test/account/preferences");
    // Idempotent: the next cron run sends nothing.
    expect(await runMonthlyReports(env, DEC_2 + 300_000)).toEqual({ sent: 0 });
    expect(db.prepare(`SELECT owner_id, kind, period FROM owner_email_log`).all()).toEqual([{ owner_id: "usr_a", kind: "monthly_report", period: "2026-11" }]);
  });

  it("waits for the owner's local month to end, and never sends after the first week", async () => {
    const { db, env } = setup({ APP_ORIGIN: "https://app.example.test" });
    seedOwner(db, { user: "usr_ny", form: "frm_ny", email: "ny@example.test" });
    db.prepare(`INSERT INTO user_preferences (user_id, timezone, updated_at) VALUES ('usr_ny', 'America/New_York', 0)`).run();
    expect(await runMonthlyReports(env, Date.UTC(2026, 11, 1, 2, 0, 0))).toEqual({ sent: 0 });
    expect(await runMonthlyReports(env, Date.UTC(2026, 11, 1, 6, 0, 0))).toEqual({ sent: 1 });

    const late = setup({ APP_ORIGIN: "https://app.example.test" });
    seedOwner(late.db, { user: "usr_l", form: "frm_l", email: "l@example.test" });
    expect(await runMonthlyReports(late.env, Date.UTC(2026, 11, 15))).toEqual({ sent: 0 });
  });

  it("is bounded per run and picks up the rest on the next run", async () => {
    const { db, env } = setup({ APP_ORIGIN: "https://app.example.test" });
    for (let i = 0; i < REPORTS_PER_RUN + 5; i++) seedOwner(db, { user: `usr_${String(i).padStart(3, "0")}`, form: `frm_${i}` });
    expect(await runMonthlyReports(env, DEC_2)).toEqual({ sent: REPORTS_PER_RUN });
    expect(await runMonthlyReports(env, DEC_2 + 300_000)).toEqual({ sent: 5 });
    expect(await runMonthlyReports(env, DEC_2 + 600_000)).toEqual({ sent: 0 });
  });

  it("does nothing in production without a dashboard origin", async () => {
    const { db, env } = setup({ ENVIRONMENT: "production" });
    seedOwner(db, { user: "usr_a", form: "frm_a" });
    expect(await runMonthlyReports(env, DEC_2)).toEqual({ sent: 0 });
  });

  it("renders zero months and fewer-than comparisons", () => {
    const zero = monthlyReportEmail({
      appName: "WebfreeForm",
      period: "2027-01",
      submissions: 0,
      spam: 1,
      emailsSent: 0,
      previousSubmissions: 3,
      activeForms: 1,
      dashboardUrl: "https://app.test/",
      preferencesUrl: "https://app.test/account/preferences",
    });
    expect(zero.text).toContain("Your forms didn't receive any submissions in January 2027. That's 3 fewer than in December.");
    expect(zero.text).toContain("1 spam message and sent 0 notification emails. You have 1 active form.");
  });
});

describe("invite email", () => {
  it("escapes the workspace name and keeps tenant text out of the subject", () => {
    const mail = inviteEmail({
      appName: "WebfreeForm",
      inviterEmail: "owner@example.test",
      workspaceName: '<b>Acme</b>\r\nBcc: x@evil.test "quoted"',
      role: "admin",
      url: "https://app.test/invite/abc",
      days: 7,
    });
    expect(mail.subject).toBe("owner@example.test invited you to a team on WebfreeForm");
    expect(mail.html).not.toContain("<b>Acme</b>");
    expect(mail.html).toContain("&lt;b&gt;Acme&lt;/b&gt;");
    expect(mail.text).not.toMatch(/\r|\nBcc/);
    expect(mail.text).toContain("as an admin");
    expect(mail.text).toContain("https://app.test/invite/abc");
  });
});
