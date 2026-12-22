import type { Context } from "hono";
import { verifyCaptcha } from "./captcha";
import type { SiteRefusal } from "./app/types";
import type { Env, PendingSubmission } from "./env";
import { lookupKey, normalizeAccessKey } from "./forms";
import { keyError, MALFORMED_KEY, recordDeletedFormHit, sendingPage, type KeyError } from "./deletedForms";
import { recordSiteRefusal } from "./formSites";
import { newId } from "./ids";
import { checkOrigin, pickRedirect, hostOf } from "./origin";
import { looksLikeEmail, oneLine, ParseError, parseSubmission, RESERVED } from "./parse";
import { allow, clientIp, hashIp, isIpBlocked, strikeIp, TOO_MANY } from "./ratelimit";
import { checkSubmissionSpam, honeypotTripped } from "./spam";
import { notificationSubject } from "./email/templates/notification";
import { escHtml, htmlResponse, simplePage } from "./htmlPage";
import { isOverQuota, OVER_QUOTA_MESSAGE, OVER_QUOTA_STATUS, secondsUntilNextMonth } from "./quota";
import { hasConfiguredLinkOrigin } from "./unsubscribe";
import { parseAttachmentIds, resolveSubmissionUploads } from "./uploads";
import { sourceMetaFrom } from "./source";

type C = Context<{ Bindings: Env }>;

// Errors are JSON for every content type, matching the Web3Forms error shape (the one exception: the
// over-quota answer to a plain HTML form post is a short HTML page, see overQuota()).
const fail = (c: C, status: 400 | 403 | 413, message: string) => c.json({ success: false, message }, status);
/** Key errors also carry a stable `code`, so a script can tell a deleted form from a typo. */
const keyFail = (c: C, e: KeyError) => c.json({ success: false, message: e.message, code: e.code }, e.status);

/** Work that may finish after the response (Workers waitUntil). Tests have no execution context: it just runs. */
function inBackground(c: C, p: Promise<unknown>) {
  const safe = p.catch((e) => console.error("Background task failed", e instanceof Error ? e.message : String(e)));
  try {
    c.executionCtx.waitUntil(safe);
  } catch {
    void safe;
  }
}

/**
 * Rate limited: 429 + Retry-After. JSON clients get the usual error shape. A plain HTML form post gets a short
 * page that says the message was NOT sent and to go back and send it again, so the visitor does not walk away
 * thinking it went through (the browser usually keeps what they typed when they go back).
 */
const tooMany = (c: C, retryAfter = 60) => {
  const accept = c.req.header("accept") ?? "";
  const type = c.req.header("content-type") ?? "";
  if (type.includes("application/json") || accept.includes("application/json") || !accept.includes("text/html")) {
    c.header("Retry-After", String(retryAfter));
    return c.json({ success: false, message: TOO_MANY }, 429);
  }
  const back = c.req.header("referer");
  const backLink = back && /^https?:\/\//i.test(back) ? `<p><a href="${escHtml(back)}">Go back to the form</a></p>` : "";
  const wait = retryAfter >= 120 ? `${Math.round(retryAfter / 60)} minutes` : "a minute";
  return htmlResponse(
    simplePage({
      title: "Message not sent yet",
      heading: "Your message was not sent",
      bodyHtml: `<p>This form is getting a lot of messages at once. Please wait ${wait}, go back and press send again.</p>${backLink}`,
      appName: c.env.APP_NAME,
    }),
    429,
    { "Retry-After": String(retryAfter) },
  );
};

/** POST /submit and POST /submit/:key, accepting Web3Forms-style field names. */
export async function handleSubmit(c: C) {
  // 1. IP gate, headers only: KV block, then the per-IP limiter. A first trip only rejects this request; a second
  //    trip within ten minutes blocks the IP for an hour (ratelimit/strikeIp).
  const ip = clientIp(c.req.raw);
  const ipHash = ip ? await hashIp(c.env, ip) : null;
  if (ipHash) {
    if (await isIpBlocked(c.env, ipHash)) return tooMany(c, 3600);
    if (!(await allow(c.env.RL_SUBMIT_IP, ipHash))) {
      const blocked = await strikeIp(c.env, ipHash, "rate_limit:ip");
      return tooMany(c, blocked ? 3600 : 60);
    }
  }

  // 2. Parse.
  let parsed;
  try {
    parsed = await parseSubmission(c.req.raw);
  } catch (e) {
    if (e instanceof ParseError) return fail(c, e.status as 400 | 413, e.message);
    throw e;
  }
  const { raw, wantsJson, files } = parsed;

  // 3. Resolve the key: format check, per-key limiter, then KV/D1.
  //    Keys are compared in lower case: D1 matches text exactly and keys are stored in lower case.
  const rawKey = (c.req.param("key") ?? raw.access_key ?? raw.apikey ?? "").trim();
  if (!rawKey) return fail(c, 400, "Missing access_key. Add a hidden access_key field to your form.");
  const accessKey = normalizeAccessKey(rawKey);
  if (!accessKey) return keyFail(c, MALFORMED_KEY);
  if (!(await allow(c.env.RL_SUBMIT_KEY, accessKey))) return tooMany(c);

  const found = await lookupKey(c.env, accessKey);
  if (found.kind !== "live") {
    // A site still posting to a deleted form: count it and maybe tell the owner, after the response. Bots that
    // fill the honeypot field are not counted.
    if (found.kind === "deleted" && !honeypotTripped(raw.botcheck)) {
      inBackground(c, recordDeletedFormHit(c.env, found, sendingPage(c.req.header("referer"), c.req.header("origin"))));
    }
    return keyFail(c, keyError(found));
  }
  const form = found.form;
  const origin = c.req.header("origin") ?? c.req.header("referer") ?? null;
  // A website whose submissions we turn away is listed on the form's page with the reason (form_sites), after the
  // response. Bots that fill the honeypot field are not counted.
  const turnedAway = (reason: SiteRefusal) => {
    if (!honeypotTripped(raw.botcheck)) inBackground(c, recordSiteRefusal(c.env, form, origin, reason));
  };
  if (form.status !== "active") {
    if (form.status === "paused") turnedAway("paused");
    return fail(c, 403, "This form is not accepting submissions right now.");
  }

  // 4. Origin allow-list (forms.allowed_domains).
  const originCheck = checkOrigin(origin, form.allowedDomains, form.allowServerSide, hostOf(c.env.APP_ORIGIN));
  if (!originCheck.ok) {
    if (originCheck.reason === "not_allowed") turnedAway("domain");
    return fail(
      c,
      403,
      originCheck.reason === "no_origin"
        ? "This form only accepts submissions from its allowed websites."
        : "This website is not allowed to use this form. Add it to the form's allowed domains.",
    );
  }

  // 5. Honeypot: bots fill hidden fields. Pretend it worked and store nothing.
  if (form.honeypot && honeypotTripped(raw.botcheck)) return respondOk(c, form.redirectUrl, raw, wantsJson);

  // 5b. Monthly plan quota (one KV read; D1 only when the owner is flagged). Small overshoot is accepted.
  if (await isOverQuota(c.env, form.ownerId)) return overQuota(c, wantsJson);

  // 6. Captcha (only when the form enables a provider).
  const captcha = await verifyCaptcha(c.env, form.captcha, raw, ip, undefined, {
    originHost: hostOf(origin),
    allowedDomains: form.allowedDomains,
  });
  if (!captcha.ok) {
    turnedAway("captcha");
    return fail(c, 400, captcha.message);
  }

  const fields: Record<string, string> = Object.create(null); // no prototype, same as raw (parse.ts)
  for (const [k, v] of Object.entries(raw)) if (!RESERVED.has(k.toLowerCase())) fields[k] = v;

  // 6b. Files (WP2, src/server/uploads): parts sent with the form plus `attachment` ids from the client uploader.
  // Checked here, written to R2 just before enqueueing. Dropped without an error when the form, the plan or the
  // server doesn't take files.
  const attachmentIds = parseAttachmentIds(raw.attachment);
  const uploads = await resolveSubmissionUploads(c.env, form, files, attachmentIds);
  if (!uploads.ok) return fail(c, uploads.status, uploads.message);
  if (uploads.usedAttachmentField) delete fields.attachment; // upl_ ids are not form content
  if (Object.keys(fields).length === 0 && uploads.uploadIds.length === 0) return fail(c, 400, "The form has no fields to send.");

  // 7. Content filter: flagged submissions are stored as spam and never emailed.
  // Also strips the `_t` timing field and checks email domains against the blocked list (WP5, spam.ts).
  const spamReason = await checkSubmissionSpam(c.env, fields, form.spamFilter ? form.spamLevel : null);
  const submitterEmail = fields.email ?? fields.Email ?? null;
  const replyCandidate = (raw.replyto ?? "").trim();
  const now = Date.now();

  const submission: PendingSubmission = {
    id: newId("sub", now),
    formId: form.formId,
    ownerId: form.ownerId,
    createdAt: now,
    isSpam: spamReason !== null,
    spamReason,
    email: submitterEmail && looksLikeEmail(submitterEmail) ? submitterEmail : null,
    senderName: fields.name ? oneLine(fields.name, 120) : null,
    // The form's default subject is stored with its {field:x} tokens filled, so the dashboard, CSV and /v1 show it
    // the way the notification did.
    subject: raw.subject ? oneLine(raw.subject) : form.defaultSubject ? notificationSubject(form.defaultSubject, fields) : null,
    // Per-submission overrides only; the consumer falls back to the form's from_name and the submitter email.
    fromName: raw.from_name ? oneLine(raw.from_name, 80) || null : null,
    replyTo: replyCandidate && looksLikeEmail(replyCandidate) ? replyCandidate : null,
    siteUrl: origin,
    ipHash,
    userAgent: c.req.header("user-agent")?.slice(0, 300) ?? null,
    country: c.req.header("cf-ipcountry") ?? null,
    fields,
    // Raw IP only with the owner's opt-in (D9); ccemail/webhook only when the form allows them. The consumer
    // re-validates both: cc keeps only this owner's verified addresses, webhook must match a registered URL.
    ipAddress: form.showVisitorIp ? ip : null,
    ccRequested: form.allowCcField && raw.ccemail ? raw.ccemail.slice(0, 1000) : null,
    webhookRequested: form.allowWebhookField && raw.webhook ? raw.webhook.slice(0, 2048) : null,
    uploadIds: uploads.uploadIds,
    // W1-C: first-touch UTM tags and referrer from the reserved _utm_* / _referrer fields (src/server/source.ts).
    sourceMeta: sourceMetaFrom(raw),
    ...(captcha.ok && captcha.unverified ? { captchaUnverified: true } : {}),
    // Dev only (no public host configured): lets the consumer build working links in emails.
    linkOrigin: hasConfiguredLinkOrigin(c.env) ? null : new URL(c.req.url).origin,
  };

  // 8. Store the files, then enqueue before responding: once send() resolves, the submission is durable.
  // Files whose submission never arrives (crash, spam cap) are deleted by the cron after an hour.
  await uploads.store();
  await c.env.JOBS.send({ t: "ingest", submission });
  return respondOk(c, form.redirectUrl, raw, wantsJson, fields);
}

/**
 * Over the owner's monthly limit: 429 + Retry-After (seconds until the 1st of next month, UTC).
 * JSON clients get the usual error shape; plain HTML form posts get a short page instead of raw JSON.
 */
function overQuota(c: C, wantsJson: boolean) {
  const retryAfter = String(secondsUntilNextMonth());
  if (wantsJson) {
    c.header("Retry-After", retryAfter);
    return c.json({ success: false, message: OVER_QUOTA_MESSAGE }, OVER_QUOTA_STATUS);
  }
  const back = c.req.header("referer");
  const backLink = back && /^https?:\/\//i.test(back) ? `<p><a href="${escHtml(back)}">Go back to the form</a></p>` : "";
  return htmlResponse(
    simplePage({
      title: "Form not accepting submissions",
      heading: "This form is not accepting submissions right now",
      bodyHtml: `<p>${escHtml(OVER_QUOTA_MESSAGE)}</p>${backLink}`,
      appName: c.env.APP_NAME,
    }),
    OVER_QUOTA_STATUS,
    { "Retry-After": retryAfter },
  );
}

function respondOk(c: C, formRedirect: string | null, raw: Record<string, string>, wantsJson: boolean, data = {}) {
  if (wantsJson) {
    return c.json({ success: true, message: "Form submitted successfully", data, body: { message: "Form submitted successfully", data } });
  }
  // Our own /thanks page lives on the site host, not on api.<domain>.
  const base = c.env.SITE_HOST ? `https://${c.env.SITE_HOST}/` : c.req.url;
  const target = pickRedirect({
    requested: raw.redirect,
    origin: c.req.header("origin") ?? c.req.header("referer"),
    formRedirect,
    requestUrl: base,
  });
  return c.redirect(target, 303);
}
