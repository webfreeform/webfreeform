---
title: "Form Submission API: POST /submit"
description: "Form submission API reference for POST /submit: request formats, headers, every response and error with examples, rate limits, monthly quotas and CORS."
section: Reference
order: 1
navTitle: POST /submit
seoTitle: "Form Submission API Reference: POST /submit | WebfreeForm"
updated: 2026-12-18
---

The WebfreeForm form submission API is one endpoint, `POST /submit`, and it is the form action URL for every HTML form, fetch call and HTTP client that sends us data. This page is the full reference: the URLs, the request formats and headers, how fields are read, every response with examples, the rate limits and monthly quota, and the CORS rules. To read submissions from your own server, use the [submissions API](/docs/reference/submissions-api).

## Endpoints

```text
POST https://api.webfreeform.com/submit
POST https://api.webfreeform.com/submit/{access_key}
```

The second form takes the access key from the URL, so the body doesn't need an access key field. When a key is in both places, the URL wins.

No authentication header is used. The access key identifies the form and is safe to publish: it can send to the form but can't read submissions or change settings. Keys are UUIDs; anything else is rejected before we look anything up.

## How The Form Endpoint Works

Every request goes through the same checks in a fixed order. The first one that fails decides the response, so a request with several problems reports only the first.

<figure class="wff-figure"><img src="/images/docs/reference/submit-api/form-submission-api-check-order-1600.webp" srcset="/images/docs/reference/submit-api/form-submission-api-check-order-800.webp 800w, /images/docs/reference/submit-api/form-submission-api-check-order-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Form submission API check order: rate limit, parse body, access key, allowed domains, captcha, then queued" width="1600" height="900" loading="lazy" decoding="async"><figcaption>Six of the ten checks, in order. The full list below adds form status, the honeypot, the monthly quota and the content check.</figcaption></figure>

The full order:

1. IP rate limit. Checked from headers alone, before the body is read.
2. Body parsing. Content type, size and field count.
3. Access key. Present, shaped like a UUID, within its per-key rate limit, and matching a form.
4. Form status. Paused or blocked forms refuse submissions.
5. Allowed domains. If the form lists any, the Origin or Referer must match.
6. Honeypot. A filled-in botcheck field ends the request with a fake success.
7. Monthly quota. The account's allowance for the month.
8. Captcha. Only when the form has a provider turned on.
9. Content and files. At least one field that isn't reserved, or a file. Files are checked against the limits and the allowed types.
10. Queue. The content filter marks spam, files are stored, the submission is queued, and we answer.

A 200 or 303 means the submission is durably queued. Saving to the dashboard and sending the notification email happen right after, outside the request.

## Request Formats

| `Content-Type` | Typical sender | Default response |
|---|---|---|
| `application/x-www-form-urlencoded` | Plain HTML form | `303` redirect |
| `multipart/form-data` | HTML form with `enctype`, or `fetch` with `FormData` | `303` redirect |
| `application/json` | `fetch` with `JSON.stringify` | JSON |

Any other content type is rejected with 400.

### Request Headers

| Header | Needed | Effect |
|---|---|---|
| `Content-Type` | Yes | Picks the body parser, as in the table above. Browsers set it for you. |
| `Accept: application/json` | For JSON from form data | Makes a URL-encoded or multipart request get JSON instead of a redirect. |
| `Origin` or `Referer` | When the form has allowed domains | Tells us which site sent the form. Browsers send at least one. |
| `Content-Length` | Set by clients | Used for the 1 MB size check on URL-encoded and JSON bodies. |

You never send cookies or an Authorization header.

### Field Handling

- Field names are trimmed. Empty names are dropped.
- A trailing `[]` is removed, so `tags[]` becomes `tags`.
- Repeated names are joined into one value, separated by `, ` (comma and space).
- In JSON bodies, arrays are joined the same way, nested objects are stored as JSON text, numbers and booleans become text, and `null` is skipped. The top level must be an object.
- File parts in multipart bodies are stored when the form has **File uploads** turned on, and dropped when it hasn't. See [File uploads](/docs/features/file-uploads) for the limits and allowed types.
- An `attachment` field holding file ids from the [client script uploader](/docs/features/file-uploads#upload-files-before-the-form-is-sent) links those files to the submission and is not stored as a field.
- Reserved fields (see the [hidden form fields reference](/docs/forms/reserved-fields)) are read and removed from the content.

### Example: URL-Encoded

```bash
curl -X POST https://api.webfreeform.com/submit \
  -H "Origin: https://example.com" \
  --data-urlencode "access_key=YOUR_ACCESS_KEY" \
  --data-urlencode "email=ada@example.com" \
  --data-urlencode "message=Hello from curl"
```

Without an Accept header this returns a 303 with a Location header. Add `-H "Accept: application/json"` to get the JSON body instead.

### Example: JSON

```bash
curl -X POST https://api.webfreeform.com/submit \
  -H "Content-Type: application/json" \
  -H "Origin: https://example.com" \
  -d '{"access_key":"YOUR_ACCESS_KEY","email":"ada@example.com","message":"Hello"}'
```

### Example: fetch From A Browser

```js
const response = await fetch("https://api.webfreeform.com/submit/YOUR_ACCESS_KEY", {
  method: "POST",
  headers: { Accept: "application/json" },
  body: new FormData(document.querySelector("form")),
});
const result = await response.json(); // { success, message, ... }
```

Command-line tests are fine for checking your setup. For production traffic, submit from the visitor's browser. A form with allowed domains rejects requests without an Origin or Referer, which is why the curl examples send one. If you need to post from your own server, turn on **Allow server-side posts** in the form's allowed domains settings; it accepts requests that carry no Origin at all.

## Limits

| Limit | Value | Behaviour |
|---|---|---|
| Distinct fields | 100 | `400 Too many fields (max 100).` |
| Field name length | 200 characters | Longer names are cut to 200 characters. |
| All field names and values together | 64,000 bytes | `413 The submission is too large.` |
| Value length | 10,000 characters | Longer values are truncated. Same-name fields are joined, and the joined value is truncated the same way. |
| Body size (URL-encoded or JSON) | 1 MB | `413 Request body is too large.` |
| Body size (multipart) | 11 MB, so 10 MB of files plus the text fields | `413 Request body is too large.` |
| Files per submission | 5, 10 MB in total | `400 Too many files. Send at most 5.` or `413 The files are too large. Send at most 10 MB in total.` |
| Fields after removing reserved ones | at least 1, or at least one file | `400 The form has no fields to send.` |
| `subject` | 200 characters, one line | Truncated; line breaks replaced by spaces. |
| `from_name` | 80 characters, one line | Truncated; line breaks replaced by spaces. |

## Rate Limits And The Monthly Limit

| Limit | Value | Response |
|---|---|---|
| Per IP address | 20 requests a minute. Tripping it blocks that IP for one hour. | `429`, `Retry-After: 60` |
| Per access key | 60 requests a minute | `429`, `Retry-After: 60` |
| Monthly submissions | 500 a month on Free, across all the account's forms | `429`, `Retry-After` in seconds until the 1st of next month (UTC) |

Rate limits are counted per Cloudflare location, so they are approximate. They exist to stop floods and scripted abuse; a real visitor sending one message never comes close. While an IP is blocked, every request from it gets the same 429 for the rest of the hour, and Retry-After still says 60, so a client that retries every minute will keep seeing 429 until the block ends.

The monthly count includes accepted submissions only: spam and honeypot hits don't count. We email the account owner when usage reaches 80% and 100%. Because counting happens just after a submission is queued, a burst can go a few submissions over the limit before it applies. If you upgrade or your limit is raised, the endpoint accepts submissions again straight away. See [pricing](/pricing) for each plan's allowance.

Over the monthly limit, a JSON request gets the usual error shape. A plain HTML form post gets a short HTML page with the same message and status 429, with a link back to the form when the browser sent a Referer.

Browsers don't expose Retry-After to scripts on other sites, so front-end code should treat any 429 as "try later" without reading the header. Server-side clients can read it normally.

## Responses

### Success With JSON

`200 OK`

```json
{
  "success": true,
  "message": "Form submitted successfully",
  "data": { "email": "ada@example.com", "message": "Hello" },
  "body": {
    "message": "Form submitted successfully",
    "data": { "email": "ada@example.com", "message": "Hello" }
  }
}
```

The data object contains the non-reserved fields as stored. The body copy exists for clients written for the Web3Forms response shape. Check success and your code works with both.

### Success With Redirect

```text
HTTP/1.1 303 See Other
Location: https://example.com/thanks
```

The Location header is chosen as described in [redirect after form submit](/docs/forms/redirects): a same-site redirect field, then the form's saved redirect, then our default thank-you page.

### Silent Outcomes

These look exactly like a success to the sender:

| Situation | Stored | Emailed |
|---|---|---|
| Honeypot `botcheck` has a value | No | No |
| Content filter flags the submission | Yes, in Spam | No |
| Captcha provider unreachable | Yes, marked unverified | Yes, unless the content filter flags it |

For a honeypot hit, the JSON data object is empty. Answering bots with a success gives them no signal to adjust and try again.

### Errors

Every error is JSON, whatever the request format, except the monthly-limit page described above:

```json
{ "success": false, "message": "..." }
```

| Status | `message` |
|---|---|
| 400 | `Missing access_key. Add a hidden access_key field to your form.` |
| 400 | `Invalid access key. Copy it again from your dashboard.` |
| 400 | `Invalid access key. No form uses this key, so check it against the key on your form's Setup page.` |
| 400 | `The form has no fields to send.` |
| 400 | `Too many fields (max 100).` |
| 400 | `Too many files. Send at most 5.` |
| 400 | `The file "x.pdf" doesn't match its type, or is a type we don't accept.` |
| 400 | `Files like "x.exe" can't be uploaded. Use PNG, JPG, GIF, WebP, PDF, TXT, CSV, DOCX, XLSX, PPTX or ZIP.` |
| 400 | `Invalid JSON body.` |
| 400 | `JSON body must be an object.` |
| 400 | `Unsupported content type. Send JSON, urlencoded or multipart form data.` |
| 400 | `Captcha verification failed. Please complete the captcha and try again.` |
| 400 | `Captcha is enabled for this form but not set up correctly. Contact the site owner.` |
| 403 | `This form is not accepting submissions right now.` |
| 403 | `This form only accepts submissions from its allowed websites.` |
| 403 | `This website is not allowed to use this form. Add it to the form's allowed domains.` |
| 410 | `This form was deleted, so the message was not sent. If it's your form, you can restore it from your WebfreeForm dashboard.` |
| 410 | `This form was deleted for good, so the message was not sent. Its owner needs to make a new form and use its access key.` |
| 413 | `Request body is too large.` |
| 413 | `The files are too large. Send at most 10 MB in total.` |
| 413 | `This form can't take more files this month.` |
| 429 | `Too many requests. Please wait a while and try again.` |
| 429 | `This form has reached its monthly submission limit, so your message was not sent. Please try again next month or contact the site owner another way.` |
| 500 | `Something went wrong on our side. Please try again.` |

Access key errors also carry a `code`, so a script can tell a typo from a deleted form without matching the message text:

| `code` | Status | When |
|---|---|---|
| `invalid_key` | 400 | The key is not a UUID. |
| `unknown_key` | 400 | No form uses the key. |
| `form_deleted` | 410 | The form, or the account it belongs to, was deleted in the last 30 days. Its owner can restore it with the same key. |
| `form_purged` | 410 | The form was deleted more than 30 days ago and removed for good. |

A full error response looks like this:

```text
HTTP/1.1 403 Forbidden
Access-Control-Allow-Origin: *
Content-Type: application/json

{"success":false,"message":"This website is not allowed to use this form. Add it to the form's allowed domains."}
```

The messages are written for the person filling in the form, so a client can show them as they are. The [JavaScript form submit guide](/docs/forms/javascript#error-responses) gives the usual cause of each one and how to handle it in code.

### Retrying

Retry a 500 or a network failure once or twice with a pause. Retry a rate-limit 429 after a minute at the earliest. Don't retry 400, 403 or 413 without changing the request: the same input will fail the same way. A successful response is final, so never retry after a 200 or 303, or the message arrives twice.

## CORS

| Header | Value |
|---|---|
| `Access-Control-Allow-Origin` | `*` |
| `Access-Control-Allow-Methods` | `POST, OPTIONS` |
| `Access-Control-Max-Age` | `86400` (preflight cached for a day) |

Requested headers such as Content-Type and Accept are allowed in preflight. Credentials (cookies) are not supported and not needed. No Access-Control-Expose-Headers header is sent, so scripts can read the status and JSON body but not Retry-After.

CORS and allowed domains do different jobs. CORS lets any site's JavaScript read our answer; the allowed domains list decides whether we accept the submission. A request from a site that isn't on the list gets a readable 403, which makes the problem easy to spot while testing.

## Other Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /health` | Returns `{"ok": true, ...}` when the service is up. Useful for self-host monitoring. |
| `GET /upload`, `POST /upload/{token}` | One-time upload URLs for the [client script uploader](/docs/features/file-uploads#upload-files-before-the-form-is-sent). Same CORS rules as `/submit`, with `GET` allowed too. |
| `GET /files/{token}` | Signed download links from notification emails and the dashboard. They expire after at most 7 days. |
| `/v1/forms`, `/v1/submissions` | The [submissions API](/docs/reference/submissions-api): read and create submissions from your own server with an API key. |

## Form API FAQ

### Is There An SDK?

No, and you don't need one. Any language that can make an HTTP POST can use the endpoint. In the browser, a plain form or a fetch call is enough.

### Can I Read Submissions Through The API?

Yes, with the [submissions API](/docs/reference/submissions-api) and an API key from your account. This endpoint only accepts submissions.

### Which URL Do I Put In The Form Action?

`https://api.webfreeform.com/submit`, with the access key in a hidden field. Or put the key on the end of the URL and leave the hidden field out.

### Does The API Change Between Versions?

The endpoint has no version number. Its field names and response shape follow the Web3Forms conventions, and changes to it are listed in the [changelog](/changelog).

## Related

- [Hidden form fields reference](/docs/forms/reserved-fields)
- [JavaScript form submit](/docs/forms/javascript), with a cause for every error.
- [Spam protection](/docs/features/spam-protection) for captchas, allowed domains and rate limits.
- [FAQ and troubleshooting](/docs/help/faq)
