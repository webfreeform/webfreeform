import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Env } from "../../env";
import { isIntegrationAvailable } from "../../integrations/availability";
import { disableIntegration, isPending, sendTestDelivery } from "../../integrations/deliver";
import { discordDisplay } from "../../integrations/discord";
import { getAccessToken, GoogleAuthRevoked, googleRedirectUri, revokeGoogleToken, startGoogleConnect, dropAccessToken } from "../../integrations/google-oauth";
import { createSpreadsheet, formatDisplay, prepareSpreadsheet, sheetsFormat, spreadsheetMeta, spreadsheetUrl, type SheetsFormat } from "../../integrations/sheets";
import { slackDisplay } from "../../integrations/slack";
import {
  DELIVERY_COLS,
  getIntegration,
  listIntegrations,
  openConfig,
  parsePublic,
  sealConfig,
  toDeliveryRecord,
  toSummary,
  type DeliveryRow,
  type IntegrationRow,
  type SheetsConfig,
  type WebhookConfig,
} from "../../integrations/store";
import { chatLabel, chatRef, createStartCode, resolveChat, sendVerifyCode, sixDigitCode, VERIFY_CODE_TTL_MS, VERIFY_MAX_TRIES, verifyCodeId } from "../../integrations/telegram";
import { newSigningSecret } from "../../integrations/webhook";
import {
  assertIntegrationRoom,
  cleanIntegrationName,
  createUrlIntegration,
  gateIntegration,
  insertIntegration,
  webhookUrlOrThrow,
} from "../../integrations/create";
import { AppError, bad, notFound } from "../errors";
import { featureLimits } from "../features";
import { assertFormOwner } from "../forms";
import { owner, v, type AppEnv } from "../http";
import type { IntegrationsData, IntegrationType } from "../types";
import { DISCORD_WEBHOOK_RE, integrationCreateSchema, integrationPatchSchema, normaliseDiscordUrl, sheetsCreateSchema, sheetsUseSchema, SLACK_WEBHOOK_RE, telegramVerifySchema } from "../validation";

/**
 * Dashboard integrations API. OWNER: WP3. Contract (client in packages/dashboard/src/lib/api.ts):
 *   GET    /api/app/forms/:id/integrations                       -> IntegrationsData
 *   POST   /api/app/forms/:id/integrations                       IntegrationConfigInput (+ name?) -> IntegrationCreated (201)
 *   POST   /api/app/forms/:id/integrations/:iid/google/use-sheet  { spreadsheetId, format? } -> { integration }
 *          (a picked spreadsheet: rows go to its "Submissions" tab, added when missing; the user's tabs are untouched)
 *   PATCH  /api/app/forms/:id/integrations/:iid                  { enabled?, name?, url?, sheetName?, format? } -> { integration }
 *   DELETE /api/app/forms/:id/integrations/:iid
 *   POST   /api/app/forms/:id/integrations/:iid/test             -> { delivery: DeliveryRecord }
 *   POST   /api/app/forms/:id/integrations/:iid/rotate-secret    -> { signingSecret }
 *   GET    /api/app/forms/:id/deliveries?cursor&integrationId    -> DeliveryPage
 *   POST   /api/app/forms/:id/integrations/telegram/link         -> TelegramLinkStart
 *   POST   /api/app/forms/:id/integrations/telegram/verify       { chat, code } -> { integration }
 *   POST   /api/app/forms/:id/integrations/google/start          -> GoogleConnectStart
 *   GET    /api/app/forms/:id/integrations/:iid/google/picker    -> GooglePickerConfig
 *   POST   /api/app/forms/:id/integrations/:iid/google/create-sheet { title, format? } -> IntegrationCreated (201)
 * Every route: ownership through assertFormOwner; unavailable types are refused with 409 and a clear message.
 * Secrets never leave the server: webhook signing secrets are returned once (create, rotate), URLs never.
 */
export const integrationRoutes = new Hono<AppEnv>();

type C = Context<AppEnv>;
const BASE = "/api/app/forms/:id";

const gate = (c: C, type: IntegrationType) => gateIntegration(c.env, owner(c).plan, type);
const assertRoom = (c: C, formId: string) => assertIntegrationRoom(c.env, owner(c).plan, formId);

async function loadOwned(c: C): Promise<{ form: { id: string; name: string }; row: IntegrationRow }> {
  const form = await assertFormOwner(c.env, owner(c).id, c.req.param("id")!);
  const row = await getIntegration(c.env, c.req.param("iid")!, form.id);
  if (!row) throw notFound("Integration not found.");
  return { form, row };
}

/** Soft KV counter; returns false once `limit` is reached inside the window. */
async function underLimit(env: Env, key: string, limit: number, ttl: number): Promise<boolean> {
  try {
    const n = Number((await env.CACHE.get(key)) ?? 0);
    if (n >= limit) return false;
    await env.CACHE.put(key, String(n + 1), { expirationTtl: ttl });
  } catch {
    /* soft limit */
  }
  return true;
}

const cleanName = cleanIntegrationName;

// ---------------------------------------------------------------------------------------------------- list

integrationRoutes.get(`${BASE}/integrations`, async (c) => {
  const form = await assertFormOwner(c.env, owner(c).id, c.req.param("id"));
  const rows = await listIntegrations(c.env, form.id);
  const limits = featureLimits(owner(c).plan).integrations;
  const data: IntegrationsData = {
    integrations: rows.map(toSummary),
    available: {
      webhook: isIntegrationAvailable(c.env, "webhook"),
      slack: isIntegrationAvailable(c.env, "slack"),
      discord: isIntegrationAvailable(c.env, "discord"),
      telegram: isIntegrationAvailable(c.env, "telegram"),
      google_sheets: isIntegrationAvailable(c.env, "google_sheets"),
    },
    maxPerForm: limits.enabled ? limits.maxPerForm : 0,
  };
  return c.json({ ok: true as const, ...data });
});

/** Runs a Google call; revoked access becomes a clear 409 instead of a 500. */
async function revokedAs409<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof GoogleAuthRevoked) throw new AppError(409, "Google access was revoked. Connect the account again.");
    throw err;
  }
}

/** Display data for a Sheets connection: names, a link to open it, and the row format (nothing secret). */
function sheetsPublic(spreadsheetId: string, title: string, sheetName: string, format: SheetsFormat): string {
  return JSON.stringify({ spreadsheet: title.slice(0, 120), sheet: sheetName.slice(0, 100), link: spreadsheetUrl(spreadsheetId), ...formatDisplay(format) });
}

/** Points a pending Sheets connection at a spreadsheet and switches it on. */
async function completeSheets(
  env: Env,
  row: IntegrationRow,
  cfg: SheetsConfig,
  o: { spreadsheetId: string; title: string; sheetName: string; format: Partial<SheetsFormat>; name: string | null },
) {
  const format = sheetsFormat(o.format);
  await env.DB.prepare(`UPDATE integrations SET config_enc = ?2, config_public = ?3, name = COALESCE(?4, name), enabled = 1, updated_at = ?5 WHERE id = ?1`)
    .bind(
      row.id,
      await sealConfig(env, { ...cfg, ...format, spreadsheetId: o.spreadsheetId, sheetName: o.sheetName }),
      sheetsPublic(o.spreadsheetId, o.title, o.sheetName, format),
      o.name,
      Date.now(),
    )
    .run();
}

// ---------------------------------------------------------------------------------------------------- create

integrationRoutes.post(`${BASE}/integrations`, v("json", integrationCreateSchema), async (c) => {
  const form = await assertFormOwner(c.env, owner(c).id, c.req.param("id"));
  const input = c.req.valid("json");
  gate(c, input.type);
  const name = cleanName(input.name);

  if (input.type === "google_sheets") {
    // Completes the account connected through /google/start: the newest Sheets integration still waiting for a file.
    const pending = (await listIntegrations(c.env, form.id)).filter((r) => r.type === "google_sheets" && isPending(r)).at(-1);
    if (!pending) throw new AppError(409, "Connect a Google account first.");
    const cfg = await openConfig<SheetsConfig>(c.env, pending);
    const meta = await revokedAs409(() => spreadsheetMeta(c.env, pending.id, cfg, input.spreadsheetId));
    if (!meta || meta.sheets.length === 0) throw bad("We could not open that spreadsheet. Pick it again.", "spreadsheetId");
    const sheetName = input.sheetName && meta.sheets.includes(input.sheetName) ? input.sheetName : meta.sheets[0]!;
    await completeSheets(c.env, pending, cfg, { spreadsheetId: input.spreadsheetId, title: meta.title, sheetName, format: { ...cfg, ...input.format }, name });
    return c.json({ ok: true as const, integration: toSummary((await getIntegration(c.env, pending.id))!) }, 201);
  }

  await assertRoom(c, form.id);

  if (input.type === "webhook" || input.type === "slack" || input.type === "discord") {
    const { row, signingSecret } = await createUrlIntegration(c.env, owner(c).plan, form.id, input);
    return c.json({ ok: true as const, integration: toSummary(row), ...(signingSecret ? { signingSecret } : {}) }, 201);
  }

  // Telegram, typed chat id or @channel: the bot posts a 6-digit code there; /telegram/verify finishes it.
  if (!input.chat) throw bad("Use Open Telegram, or enter a chat id or @channel.", "chat");
  if (!(await underLimit(c.env, `tgcode:${owner(c).id}:${Math.floor(Date.now() / 3_600_000)}`, 10, 3700))) {
    throw new AppError(429, "Too many codes sent. Try again in an hour.");
  }
  const chat = await resolveChat(c.env, input.chat);
  const bot = c.env.TELEGRAM_BOT_USERNAME ? `@${c.env.TELEGRAM_BOT_USERNAME.replace(/^@/, "")}` : "the bot";
  if (!chat) throw bad(`${bot} can't see that chat. Add it to the chat first (as an admin for channels), then try again.`, "chat");
  // A new code for the same chat replaces the old attempt.
  await c.env.DB.prepare(
    `DELETE FROM integrations WHERE form_id = ?1 AND type = 'telegram' AND json_extract(config_public, '$.pending') = 'true'
       AND json_extract(config_public, '$.input') = ?2`,
  )
    .bind(form.id, input.chat)
    .run();
  const chatId = String(chat.id);
  const row = await insertIntegration(c.env, {
    formId: form.id,
    type: "telegram",
    name,
    enabled: false,
    config: { chatId },
    display: { chat: chatLabel(chat), chatType: chat.type, pending: "true", input: input.chat },
  });
  const code = sixDigitCode();
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO link_codes (id, purpose, owner_id, user_id, form_id, data, expires_at, created_at) VALUES (?1, 'telegram_verify', ?2, ?3, ?4, ?5, ?6, ?7)`,
  )
    .bind(await verifyCodeId(row.id, code), owner(c).id, c.get("session").user.id, form.id, JSON.stringify({ integrationId: row.id }), now + VERIFY_CODE_TTL_MS, now)
    .run();
  if (!(await sendVerifyCode(c.env, chatId, code))) {
    await c.env.DB.prepare(`DELETE FROM integrations WHERE id = ?1`).bind(row.id).run();
    throw bad(`${bot} could not post in that chat. Check that it can send messages there.`, "chat");
  }
  return c.json({ ok: true as const, integration: toSummary(row) }, 201);
});

// ---------------------------------------------------------------------------------------------------- telegram

integrationRoutes.post(`${BASE}/integrations/telegram/link`, async (c) => {
  const form = await assertFormOwner(c.env, owner(c).id, c.req.param("id"));
  gate(c, "telegram");
  await assertRoom(c, form.id);
  const start = await createStartCode(c.env, { ownerId: owner(c).id, userId: c.get("session").user.id, formId: form.id });
  return c.json({ ok: true as const, ...start });
});

integrationRoutes.post(`${BASE}/integrations/telegram/verify`, v("json", telegramVerifySchema), async (c) => {
  const form = await assertFormOwner(c.env, owner(c).id, c.req.param("id"));
  gate(c, "telegram");
  const { chat, code } = c.req.valid("json");
  const row = (await listIntegrations(c.env, form.id)).find((r) => r.type === "telegram" && isPending(r) && parsePublic(r).input === chat);
  if (!row) throw bad("Send a code to this chat first.", "chat");
  if (!(await underLimit(c.env, `tgverify:${row.id}`, VERIFY_MAX_TRIES, Math.ceil(VERIFY_CODE_TTL_MS / 1000)))) {
    throw new AppError(429, "Too many tries. Send a new code.");
  }
  const now = Date.now();
  const claimed = await c.env.DB.prepare(
    `UPDATE link_codes SET used_at = ?3 WHERE id = ?1 AND purpose = 'telegram_verify' AND form_id = ?2 AND used_at IS NULL AND expires_at > ?3 RETURNING id`,
  )
    .bind(await verifyCodeId(row.id, code), form.id, now)
    .first();
  if (!claimed) throw bad("That code is wrong or has expired.", "code");
  const pub = parsePublic(row);
  const cfg = await openConfig<{ chatId: string }>(c.env, row);
  const display = { chat: pub.chat ?? chat, chatType: pub.chatType ?? "", _chatRef: await chatRef(c.env, cfg.chatId) };
  await c.env.DB.prepare(`UPDATE integrations SET enabled = 1, config_public = ?2, updated_at = ?3 WHERE id = ?1`).bind(row.id, JSON.stringify(display), now).run();
  return c.json({ ok: true as const, integration: toSummary((await getIntegration(c.env, row.id))!) });
});

// ---------------------------------------------------------------------------------------------------- google

integrationRoutes.post(`${BASE}/integrations/google/start`, async (c) => {
  const form = await assertFormOwner(c.env, owner(c).id, c.req.param("id"));
  gate(c, "google_sheets");
  // Drop abandoned connections for this form first, so they never fill the form's slots.
  for (const r of await listIntegrations(c.env, form.id)) {
    if (r.type === "google_sheets" && isPending(r)) await removeIntegration(c.env, r);
  }
  await assertRoom(c, form.id);
  const start = await startGoogleConnect(c.env, {
    ownerId: owner(c).id,
    userId: c.get("session").user.id,
    formId: form.id,
    redirectUri: googleRedirectUri(c.env, new URL(c.req.url).origin),
  });
  return c.json({ ok: true as const, ...start });
});

integrationRoutes.get(`${BASE}/integrations/:iid/google/picker`, async (c) => {
  const { row } = await loadOwned(c);
  gate(c, "google_sheets");
  if (row.type !== "google_sheets") throw bad("This is not a Google Sheets integration.");
  const cfg = await openConfig<SheetsConfig>(c.env, row);
  try {
    const accessToken = await getAccessToken(c.env, row.id, cfg.refreshToken);
    return c.json({ ok: true as const, accessToken, apiKey: c.env.GOOGLE_PICKER_API_KEY ?? "", appId: c.env.GOOGLE_PROJECT_NUMBER ?? "" });
  } catch (err) {
    if (err instanceof GoogleAuthRevoked) throw new AppError(409, "Google access was revoked. Connect the account again.");
    throw err;
  }
});

integrationRoutes.post(`${BASE}/integrations/:iid/google/create-sheet`, v("json", sheetsCreateSchema), async (c) => {
  const { row } = await loadOwned(c);
  gate(c, "google_sheets");
  if (row.type !== "google_sheets") throw bad("This is not a Google Sheets integration.");
  const input = c.req.valid("json");
  // A few per hour per form is plenty; each one is a new file in the user's Drive.
  if (!(await underLimit(c.env, `gsheet-create:${row.form_id}:${Math.floor(Date.now() / 3_600_000)}`, 10, 3700))) throw new AppError(429, "Too many new spreadsheets. Try again in an hour, or pick an existing one.");
  const cfg = await openConfig<SheetsConfig>(c.env, row);
  const made = await revokedAs409(() => createSpreadsheet(c.env, row.id, cfg, input.title));
  if ("error" in made) throw new AppError(409, `Google could not create the spreadsheet. ${made.error}`);
  await completeSheets(c.env, row, cfg, { spreadsheetId: made.spreadsheetId, title: made.title, sheetName: made.sheetName, format: { ...cfg, ...input.format }, name: null });
  return c.json({ ok: true as const, integration: toSummary((await getIntegration(c.env, row.id))!) }, 201);
});

integrationRoutes.post(`${BASE}/integrations/:iid/google/use-sheet`, v("json", sheetsUseSchema), async (c) => {
  const { row } = await loadOwned(c);
  gate(c, "google_sheets");
  if (row.type !== "google_sheets") throw bad("This is not a Google Sheets integration.");
  const input = c.req.valid("json");
  const cfg = await openConfig<SheetsConfig>(c.env, row);
  const target = await revokedAs409(() => prepareSpreadsheet(c.env, row.id, cfg, input.spreadsheetId));
  if (!target) throw bad("We could not open that spreadsheet. Pick it again.", "spreadsheetId");
  await completeSheets(c.env, row, cfg, { spreadsheetId: input.spreadsheetId, title: target.title, sheetName: target.sheetName, format: { ...cfg, ...input.format }, name: null });
  return c.json({ ok: true as const, integration: toSummary((await getIntegration(c.env, row.id))!) });
});

// ---------------------------------------------------------------------------------------------------- update / delete

async function removeIntegration(env: Env, row: IntegrationRow) {
  if (row.type === "google_sheets") {
    try {
      const cfg = await openConfig<SheetsConfig>(env, row);
      await revokeGoogleToken(cfg.refreshToken);
    } catch {
      /* best effort */
    }
    await dropAccessToken(env, row.id);
  }
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM deliveries WHERE integration_id = ?1`).bind(row.id),
    env.DB.prepare(`DELETE FROM integrations WHERE id = ?1`).bind(row.id),
  ]);
}

integrationRoutes.patch(`${BASE}/integrations/:iid`, v("json", integrationPatchSchema), async (c) => {
  const { row } = await loadOwned(c);
  const patch = c.req.valid("json");
  const now = Date.now();
  const sets: string[] = [];
  const args: unknown[] = [];
  const set = (sql: string, value: unknown) => {
    args.push(value);
    sets.push(`${sql} = ?${args.length + 1}`);
  };

  if (patch.name !== undefined) set("name", cleanName(patch.name));

  if (patch.url !== undefined) {
    if (row.type === "webhook") {
      const url = await webhookUrlOrThrow(c.env, patch.url);
      const cfg = await openConfig<WebhookConfig>(c.env, row);
      set("config_enc", await sealConfig(c.env, { ...cfg, url }));
      set("config_public", JSON.stringify({ host: new URL(url).hostname }));
    } else if (row.type === "slack") {
      if (!SLACK_WEBHOOK_RE.test(patch.url.trim())) throw bad("Paste a Slack incoming webhook URL (https://hooks.slack.com/services/...).", "url");
      set("config_enc", await sealConfig(c.env, { url: patch.url.trim() }));
      set("config_public", JSON.stringify(slackDisplay(patch.url.trim())));
    } else if (row.type === "discord") {
      const url = normaliseDiscordUrl(patch.url);
      if (!DISCORD_WEBHOOK_RE.test(url)) throw bad("Paste a Discord webhook URL (https://discord.com/api/webhooks/...).", "url");
      set("config_enc", await sealConfig(c.env, { url }));
      set("config_public", JSON.stringify(discordDisplay(url)));
    } else {
      throw bad("This integration has no URL.", "url");
    }
  }

  if (patch.sheetName !== undefined || patch.format !== undefined) {
    if (row.type !== "google_sheets") throw bad("Only Google Sheets has a sheet and a row format.", patch.sheetName !== undefined ? "sheetName" : "format");
    gate(c, "google_sheets");
    const cfg = await openConfig<SheetsConfig>(c.env, row);
    if (!cfg.spreadsheetId) throw new AppError(409, "Pick a spreadsheet first.");
    const next: SheetsConfig = { ...cfg };
    const pub = parsePublic(row);
    if (patch.sheetName !== undefined) {
      const meta = await spreadsheetMeta(c.env, row.id, cfg, cfg.spreadsheetId).catch(() => null);
      if (!meta) throw bad("We could not open the spreadsheet. Pick it again.", "sheetName");
      if (!meta.sheets.includes(patch.sheetName)) throw bad(`There is no sheet called "${patch.sheetName.slice(0, 100)}" in this spreadsheet.`, "sheetName");
      next.sheetName = patch.sheetName;
    }
    const format = sheetsFormat({ ...cfg, ...patch.format });
    Object.assign(next, format);
    set("config_enc", await sealConfig(c.env, next));
    set("config_public", sheetsPublic(cfg.spreadsheetId, pub.spreadsheet ?? "Spreadsheet", next.sheetName ?? "", format));
  }

  if (patch.enabled === true) {
    gate(c, row.type);
    if (isPending(row)) throw new AppError(409, "Finish the setup first.");
    set("enabled", 1);
    set("failure_count", 0);
    set("disabled_reason", null);
  } else if (patch.enabled === false) {
    set("enabled", 0);
    set("disabled_reason", null);
  }

  if (sets.length > 0) {
    set("updated_at", now);
    await c.env.DB.prepare(`UPDATE integrations SET ${sets.join(", ")} WHERE id = ?1`).bind(row.id, ...args).run();
  }
  if (patch.enabled === false) {
    // Switched off by the owner: queued retries stop here.
    await c.env.DB.prepare(
      `UPDATE deliveries SET status = 'skipped', error = 'The integration was switched off.', next_retry_at = NULL, updated_at = ?2
        WHERE integration_id = ?1 AND status = 'retrying'`,
    )
      .bind(row.id, now)
      .run();
  }
  return c.json({ ok: true as const, integration: toSummary((await getIntegration(c.env, row.id))!) });
});

integrationRoutes.delete(`${BASE}/integrations/:iid`, async (c) => {
  const { row } = await loadOwned(c);
  await removeIntegration(c.env, row);
  return c.json({ ok: true as const });
});

integrationRoutes.post(`${BASE}/integrations/:iid/rotate-secret`, async (c) => {
  const { row } = await loadOwned(c);
  if (row.type !== "webhook") throw bad("Only webhooks have a signing secret.");
  const cfg = await openConfig<WebhookConfig>(c.env, row);
  const secret = newSigningSecret();
  await c.env.DB.prepare(`UPDATE integrations SET config_enc = ?2, updated_at = ?3 WHERE id = ?1`)
    .bind(row.id, await sealConfig(c.env, { ...cfg, secret }), Date.now())
    .run();
  return c.json({ ok: true as const, signingSecret: secret });
});

integrationRoutes.post(`${BASE}/integrations/:iid/test`, async (c) => {
  const { form, row } = await loadOwned(c);
  gate(c, row.type);
  if (isPending(row)) throw new AppError(409, "Finish the setup first.");
  if (!(await underLimit(c.env, `itest:${row.id}:${Math.floor(Date.now() / 60_000)}`, 5, 120))) {
    throw new AppError(429, "Too many tests. Wait a minute and try again.");
  }
  const delivery = await sendTestDelivery(c.env, row, form.name);
  // A test that finds the target gone (bot removed, access revoked) switches it off like a real delivery would.
  if (delivery.status === "failed" && row.enabled === 1 && /revoked|can no longer post|deleted or access/i.test(delivery.error ?? "")) {
    await disableIntegration(c.env, row, delivery.error ?? "The target is gone.", new URL(c.req.url).origin);
  }
  return c.json({ ok: true as const, delivery });
});

// ---------------------------------------------------------------------------------------------------- delivery log

const deliveriesQuery = z.object({
  cursor: z.string().regex(/^dlv_[0-9A-Z]{26}$/).optional(),
  integrationId: z.string().regex(/^int_[0-9A-Za-z_]{1,40}$/).optional(),
});
const PAGE = 50;

integrationRoutes.get(`${BASE}/deliveries`, v("query", deliveriesQuery), async (c) => {
  const form = await assertFormOwner(c.env, owner(c).id, c.req.param("id"));
  const q = c.req.valid("query");
  const where = [`form_id = ?1`, `integration_id IS NOT NULL`];
  const args: unknown[] = [form.id];
  if (q.integrationId) {
    args.push(q.integrationId);
    where.push(`integration_id = ?${args.length}`);
  }
  if (q.cursor) {
    args.push(q.cursor);
    where.push(`id < ?${args.length}`);
  }
  const { results } = await c.env.DB.prepare(`SELECT ${DELIVERY_COLS} FROM deliveries WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ${PAGE + 1}`)
    .bind(...args)
    .all<DeliveryRow>();
  const items = results.slice(0, PAGE).map(toDeliveryRecord);
  return c.json({ ok: true as const, items, nextCursor: results.length > PAGE ? (items.at(-1)?.id ?? null) : null });
});
