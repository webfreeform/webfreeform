import { afterEach, describe, expect, it, vi } from "vitest";
import { getBillingState, handleDodoWebhook, retryRenewalsOfDeletedAccounts, startCheckout, syncSubscription, setRenewal, stopRenewalsForDeletion } from "../../src/server/billing";
import { billingConfig } from "../../src/server/billing/dodo";
import { signWebhook, verifyWebhookSignature } from "../../src/server/billing/webhookSignature";
import type { Env } from "../../src/server/env";
import { purgeDeletedData } from "../../src/server/purge";
import { createD1, createKv, seedOwner } from "./helpers/d1";

const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
const PRODUCTS = { pro_month: "pdt_pm", pro_year: "pdt_py", agency_month: "pdt_am", agency_year: "pdt_ay" };

type Sub = ReturnType<typeof sub>;
/** A fake Dodo API: subscriptions live in `subs`; webhooks make the handler fetch them from here. */
function fakeDodo() {
  const subs = new Map<string, Sub>();
  const calls: { method: string; path: string; body: any; auth: string | null }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname + u.search, body, auth: new Headers(init.headers).get("Authorization") });
    expect(u.origin).toBe("https://test.dodopayments.com");
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
    const m = u.pathname.match(/^\/subscriptions\/([^/]+)(\/change-plan)?$/);
    if (u.pathname === "/checkouts") return json({ session_id: "cks_1", checkout_url: "https://test.checkout.dodopayments.com/session/cks_1" });
    if (u.pathname === "/subscriptions" && method === "GET") {
      const cid = u.searchParams.get("customer_id");
      const st = u.searchParams.get("status");
      return json({ items: [...subs.values()].filter((x) => x.customer.customer_id === cid && (!st || x.status === st)) });
    }
    if (m) {
      const cur = subs.get(decodeURIComponent(m[1]));
      if (!cur) return json({ message: "not found" }, 404);
      if (m[2]) cur.product_id = body.product_id;
      else if (method === "PATCH") {
        if ("cancel_at_next_billing_date" in body) cur.cancel_at_next_billing_date = body.cancel_at_next_billing_date;
      }
      return json(cur);
    }
    if (/^\/customers\/[^/]+\/customer-portal\/session$/.test(u.pathname)) return json({ link: "https://customer.dodopayments.com/portal/x" });
    return json({ message: "unexpected" }, 500);
  });
  return { subs, calls };
}

function setup(over: Partial<Env> = {}) {
  const dodoApi = fakeDodo();
  const { db, d1 } = createD1();
  const { kv, store } = createKv();
  const env = {
    DB: d1,
    CACHE: kv,
    ENVIRONMENT: "test",
    SECRET_KEY: "test-secret",
    DODO_API_KEY: "dodo_test_x",
    DODO_WEBHOOK_SECRET: SECRET,
    DODO_MODE: "test",
    DODO_PRODUCTS: JSON.stringify(PRODUCTS),
    BILLING_TESTERS: "usr_a",
    ...over,
  } as unknown as Env;
  currentSubs = dodoApi.subs;
  seedOwner(db, { user: "usr_a", form: "frm_a", email: "a@example.test" });
  seedOwner(db, { user: "usr_b", form: "frm_b", email: "b@example.test" });
  const plan = (u: string) => (db.prepare(`SELECT plan FROM users WHERE id = ?`).get(u) as { plan: string }).plan;
  return { db, env, store, plan, ...dodoApi };
}

const sub = (o: Partial<{ id: string; status: string; product: string; user: string; customer: string; cancel: boolean; next: string }> = {}) => ({
  payload_type: "Subscription",
  subscription_id: o.id ?? "sub_test1",
  status: o.status ?? "active",
  product_id: o.product ?? "pdt_pm",
  customer: { customer_id: o.customer ?? "cus_a", email: "a@example.test" },
  metadata: (o.user === undefined ? { user_id: "usr_a", app: "webfreeform" } : o.user ? { user_id: o.user, app: "webfreeform" } : {}) as Record<string, string>,
  next_billing_date: o.next ?? "2027-01-14T00:00:00Z",
  cancel_at_next_billing_date: o.cancel ?? false,
});

let n = 0;
let currentSubs: Map<string, Sub> | null = null;
async function deliver(env: Env, type: string, data: any, at = new Date().toISOString(), opts: { id?: string; secret?: string; stale?: boolean } = {}) {
  if (currentSubs && data?.subscription_id && !opts.stale) currentSubs.set(data.subscription_id, structuredClone(data));
  const body = JSON.stringify({ business_id: "bus_x", type, timestamp: at, data });
  const id = opts.id ?? `msg_${++n}`;
  const ts = Math.floor(Date.now() / 1000);
  const req = new Request("https://api.example.test/hooks/dodo", {
    method: "POST",
    headers: { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": await signWebhook(opts.secret ?? SECRET, id, ts, body) },
    body,
  });
  return handleDodoWebhook(env, req);
}

afterEach(() => vi.unstubAllGlobals());

describe("webhook signature (Standard Webhooks)", () => {
  it("accepts a correct signature, refuses a wrong one, a wrong secret and an old timestamp", async () => {
    const body = '{"a":1}';
    const ts = Math.floor(Date.now() / 1000);
    const sig = await signWebhook(SECRET, "msg_1", ts, body);
    expect(await verifyWebhookSignature(SECRET, { id: "msg_1", timestamp: String(ts), signature: sig }, body)).toBeNull();
    expect(await verifyWebhookSignature(SECRET, { id: "msg_1", timestamp: String(ts), signature: `v1,AAAA ${sig}` }, body)).toBeNull();
    expect(await verifyWebhookSignature(SECRET, { id: "msg_1", timestamp: String(ts), signature: sig }, '{"a":2}')).toBe("bad signature");
    const other = await signWebhook(`whsec_${btoa("another-secret-another-secret!!")}`, "msg_1", ts, body);
    expect(await verifyWebhookSignature(SECRET, { id: "msg_1", timestamp: String(ts), signature: other }, body)).toBe("bad signature");
    expect(await verifyWebhookSignature(SECRET, { id: "msg_1", timestamp: String(ts - 3600), signature: sig }, body)).toBe("stale timestamp");
    expect(await verifyWebhookSignature(SECRET, { id: null, timestamp: String(ts), signature: sig }, body)).toBe("missing headers");
  });
});

describe("billing config", () => {
  it("is off unless every Dodo setting is present and valid", () => {
    expect(billingConfig(setup().env)).not.toBeNull();
    expect(billingConfig(setup({ DODO_MODE: undefined }).env)).toBeNull();
    expect(billingConfig(setup({ DODO_PRODUCTS: '{"pro_month":"pdt_pm"}' }).env)).toBeNull();
    expect(billingConfig(setup({ DODO_PRODUCTS: "not json" }).env)).toBeNull();
  });
  it("test mode only lets listed testers buy; live mode lets everyone", async () => {
    const { env } = setup();
    expect((await getBillingState(env, "usr_a")).available).toBe(true);
    expect((await getBillingState(env, "usr_b")).available).toBe(false);
    await expect(startCheckout(env, "https://app.example.test", { id: "usr_b", email: "b@example.test" }, "pro", "month")).rejects.toThrow(/aren't open yet/);
    const live = setup({ DODO_MODE: "live" }).env;
    expect((await getBillingState(live, "usr_b")).available).toBe(true);
  });
});

describe("Dodo webhook", () => {
  it("upgrades on subscription.active, survives a duplicate, downgrades on expiry", async () => {
    const { env, plan, store } = setup();
    store.set("quota:usr_a", "1");
    const res = await deliver(env, "subscription.active", sub(), undefined, { id: "msg_dup" });
    expect(res.status).toBe(200);
    expect(plan("usr_a")).toBe("pro");
    expect(store.has("quota:usr_a")).toBe(false);
    const again = await deliver(env, "subscription.active", sub(), undefined, { id: "msg_dup" });
    expect(await again.json()).toMatchObject({ duplicate: true });
    const state = await getBillingState(env, "usr_a");
    expect(state.subscription).toMatchObject({ plan: "pro", interval: "month", status: "active", cancelAtPeriodEnd: false });
    expect(state.subscription!.currentPeriodEnd).toBe(Date.parse("2027-01-14T00:00:00Z"));

    await deliver(env, "subscription.plan_changed", sub({ product: "pdt_ay" }));
    expect(plan("usr_a")).toBe("agency");
    await deliver(env, "subscription.expired", sub({ product: "pdt_ay", status: "expired" }));
    expect(plan("usr_a")).toBe("free");
  });

  it("keeps the plan while Dodo retries a failed renewal (past_due) but not on hold", async () => {
    const { env, plan } = setup();
    await deliver(env, "subscription.active", sub());
    await deliver(env, "subscription.past_due", sub({ status: "past_due" }));
    expect(plan("usr_a")).toBe("pro");
    await deliver(env, "subscription.on_hold", sub({ status: "on_hold" }));
    expect(plan("usr_a")).toBe("free");
    await deliver(env, "subscription.renewed", sub({ status: "active" }));
    expect(plan("usr_a")).toBe("pro");
  });

  it("a late, out-of-order event can't undo a newer state: Dodo's current state is applied", async () => {
    const { env, plan } = setup();
    await deliver(env, "subscription.active", sub());
    await deliver(env, "subscription.cancelled", sub({ status: "cancelled" }));
    expect(plan("usr_a")).toBe("free");
    await deliver(env, "subscription.active", sub(), "2026-12-14T11:00:00Z", { stale: true });
    expect(plan("usr_a")).toBe("free");
  });

  it("test mode: a test payment never upgrades an account that isn't a tester, or one named without our app tag", async () => {
    const { env, plan } = setup();
    await deliver(env, "subscription.active", sub({ id: "sub_bbb", user: "usr_b", customer: "cus_b" }));
    expect(plan("usr_b")).toBe("free");
    const noTag = sub({ id: "sub_ccc", customer: "cus_c" });
    noTag.metadata = { user_id: "usr_a" };
    await deliver(env, "subscription.active", noTag);
    expect(plan("usr_a")).toBe("free");
  });

  it("a second paying subscription stops the older one renewing", async () => {
    const { env, plan, subs } = setup();
    await deliver(env, "subscription.active", sub({ id: "sub_old" }));
    await deliver(env, "subscription.active", sub({ id: "sub_new", product: "pdt_am" }));
    expect(plan("usr_a")).toBe("agency");
    expect(subs.get("sub_old")!.cancel_at_next_billing_date).toBe(true);
    expect(subs.get("sub_new")!.cancel_at_next_billing_date).toBe(false);
  });

  it("a subscription moved to a product we don't sell stops granting", async () => {
    const { env, plan } = setup();
    await deliver(env, "subscription.active", sub());
    await deliver(env, "subscription.plan_changed", sub({ product: "pdt_other" }));
    expect(plan("usr_a")).toBe("free");
  });

  it("a Dodo customer reused for another account doesn't block the webhook", async () => {
    const { env, plan } = setup({ BILLING_TESTERS: "usr_a,usr_b" });
    await deliver(env, "subscription.active", sub({ id: "sub_aaa" }));
    const res = await deliver(env, "subscription.active", sub({ id: "sub_bbb", user: "usr_b" }));
    expect(res.status).toBe(200);
    expect(plan("usr_b")).toBe("pro");
  });

  it("refuses bad signatures and leaves unknown accounts and products alone", async () => {
    const { env, plan } = setup();
    const bad = await deliver(env, "subscription.active", sub(), undefined, { secret: `whsec_${btoa("wrong-secret-wrong-secret-wrong")}` });
    expect(bad.status).toBe(401);
    expect(await bad.text()).toBe("");
    expect(plan("usr_a")).toBe("free");
    expect((await deliver(env, "subscription.active", sub({ user: "usr_nobody", customer: "cus_x" }))).status).toBe(200);
    expect((await deliver(env, "subscription.active", sub({ product: "pdt_other" }))).status).toBe(200);
    expect(plan("usr_a")).toBe("free");
    expect((await deliver(env, "payment.succeeded", { payload_type: "Payment", payment_id: "pay_1" })).status).toBe(200);
  });

  it("finds the account by Dodo customer when metadata is missing, and never touches a hand-set custom plan", async () => {
    const { env, plan, db } = setup();
    await deliver(env, "subscription.active", sub({ id: "sub_first" }));
    await deliver(env, "subscription.active", sub({ id: "sub_second", user: "", product: "pdt_am" }));
    expect(plan("usr_a")).toBe("agency");
    db.prepare(`UPDATE users SET plan = 'partner' WHERE id = 'usr_a'`).run();
    await deliver(env, "subscription.expired", sub({ id: "sub_second", user: "", product: "pdt_am", status: "expired" }));
    expect(plan("usr_a")).toBe("partner");
  });

  it("is switched off without the Dodo settings", async () => {
    const { env } = setup({ DODO_API_KEY: undefined });
    expect((await deliver(env, "subscription.active", sub())).status).toBe(404);
  });
});

describe("checkout, plan switch, portal and renewal", () => {
  it("opens a Dodo checkout with our account id in metadata", async () => {
    const { env, calls } = setup();
    const res = await startCheckout(env, "https://app.example.test", { id: "usr_a", email: "a@example.test", name: "Ann" }, "agency", "year");
    expect(res).toEqual({ url: "https://test.checkout.dodopayments.com/session/cks_1" });
    expect(calls[0]).toMatchObject({ method: "POST", path: "/checkouts", auth: "Bearer dodo_test_x" });
    expect(calls[0].body).toMatchObject({
      product_cart: [{ product_id: "pdt_ay", quantity: 1 }],
      customer: { email: "a@example.test", name: "Ann" },
      return_url: "https://app.example.test/account/billing?checkout=done",
      metadata: { user_id: "usr_a", app: "webfreeform" },
    });
  });

  it("switches an active plan in place instead of opening a second subscription", async () => {
    const { env, plan, calls } = setup();
    await deliver(env, "subscription.active", sub());
    calls.length = 0;
    expect(await startCheckout(env, "https://app.example.test", { id: "usr_a", email: "a@example.test" }, "agency", "month")).toEqual({ changed: true });
    expect(calls[0]).toMatchObject({ method: "POST", path: "/subscriptions/sub_test1/change-plan" });
    expect(calls[0].body).toMatchObject({ product_id: "pdt_am", quantity: 1, proration_billing_mode: "prorated_immediately" });
    expect(plan("usr_a")).toBe("agency");
    await expect(startCheckout(env, "https://app.example.test", { id: "usr_a", email: "a@example.test" }, "agency", "month")).rejects.toThrow(/already on this plan/);
  });

  it("finds a paid plan whose webhook hasn't arrived and switches it instead of selling a second one", async () => {
    const { env, plan, subs, calls } = setup();
    await deliver(env, "subscription.cancelled", sub({ id: "sub_gone", status: "cancelled" }));
    subs.set("sub_fresh", sub({ id: "sub_fresh", customer: "cus_a" }));
    calls.length = 0;
    expect(await startCheckout(env, "https://app.example.test", { id: "usr_a", email: "a@example.test" }, "agency", "month")).toEqual({ changed: true });
    expect(calls.some((c) => c.path.startsWith("/checkouts"))).toBe(false);
    expect(calls.some((c) => c.path === "/subscriptions/sub_fresh/change-plan")).toBe(true);
    expect(plan("usr_a")).toBe("agency");
  });

  it("sync after checkout applies only the caller's own subscription", async () => {
    const { env, plan, subs } = setup({ BILLING_TESTERS: "usr_a,usr_b" });
    subs.set("sub_new", sub({ id: "sub_new" }));
    expect(await syncSubscription(env, "usr_a", "sub_new")).toMatchObject({ plan: "pro", status: "active" });
    expect(plan("usr_a")).toBe("pro");
    await expect(syncSubscription(env, "usr_b", "sub_new")).rejects.toThrow(/not found/);
    expect(plan("usr_b")).toBe("free");
  });

  it("cancels at period end and undoes it; account deletion stops renewal", async () => {
    const { env, plan, subs } = setup();
    await deliver(env, "subscription.active", sub());
    expect(await setRenewal(env, "usr_a", false)).toMatchObject({ cancelAtPeriodEnd: true, status: "active" });
    expect(plan("usr_a")).toBe("pro");
    expect(await setRenewal(env, "usr_a", true)).toMatchObject({ cancelAtPeriodEnd: false });
    await stopRenewalsForDeletion(env, "usr_a");
    expect(subs.get("sub_test1")!.cancel_at_next_billing_date).toBe(true);
  });

  describe("with two subscriptions, the older one already told to end", () => {
    async function twoSubs() {
      const t = setup();
      const later = (ms: number) => new Date(Date.now() + ms).toISOString();
      await deliver(t.env, "subscription.active", sub({ id: "sub_pro" }), later(0));
      await deliver(t.env, "subscription.active", sub({ id: "sub_agency", product: "pdt_am" }), later(1000));
      expect(t.subs.get("sub_pro")!.cancel_at_next_billing_date).toBe(true);
      return { ...t, later };
    }

    it("the billing page shows the one that goes on", async () => {
      const { env } = await twoSubs();
      expect((await getBillingState(env, "usr_a")).subscription).toMatchObject({ plan: "agency" });
    });

    it("Cancel stops every renewal", async () => {
      const { env, subs } = await twoSubs();
      await setRenewal(env, "usr_a", false);
      expect([...subs.values()].map((s) => s.cancel_at_next_billing_date)).toEqual([true, true]);
    });

    it("a late event for the ending one doesn't stop the other", async () => {
      const { env, subs, later } = await twoSubs();
      await deliver(env, "subscription.updated", subs.get("sub_pro"), later(2000));
      expect(subs.get("sub_agency")!.cancel_at_next_billing_date).toBe(false);
    });
  });

  it("a subscription that ended without us hearing of it doesn't hold up the purge", async () => {
    const { env, db, subs } = setup();
    await deliver(env, "subscription.active", sub());
    db.prepare(`UPDATE users SET deleted_at = 1 WHERE id = 'usr_a'`).run();
    subs.get("sub_test1")!.status = "cancelled";
    const dodo = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) =>
      init.method === "PATCH" ? Response.json({ message: "subscription is not active" }, { status: 409 }) : dodo(url, init),
    );
    await purgeDeletedData(env);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM users WHERE id = 'usr_a'`).get()).toEqual({ n: 0 });
  });

  it("a deleted account Dodo couldn't be told about is not purged until its renewal is stopped", async () => {
    const { env, db, subs } = setup();
    await deliver(env, "subscription.active", sub());
    const now = Date.now();
    db.prepare(`UPDATE users SET deleted_at = ? WHERE id = 'usr_a'`).run(now - 40 * 86_400_000);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const live = subs.get("sub_test1")!;
    const dodo = globalThis.fetch;
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    await purgeDeletedData(env, now);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM users WHERE id = 'usr_a'`).get()).toEqual({ n: 1 });
    vi.stubGlobal("fetch", dodo);
    expect(await retryRenewalsOfDeletedAccounts(env)).toEqual({ stopped: 1 });
    expect(live.cancel_at_next_billing_date).toBe(true);
    await purgeDeletedData(env, now);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM users WHERE id = 'usr_a'`).get()).toEqual({ n: 0 });
    quiet.mockRestore();
  });
});
