---
title: JavaScript Form Submit With fetch
description: JavaScript form submit with fetch, using FormData or JSON. Timeouts, a disabled button, aria-live messages and handling every error the API returns.
section: Building forms
order: 3
navTitle: JavaScript / AJAX
seoTitle: "JavaScript Form Submit With fetch (AJAX, JSON) | WebfreeForm"
updated: 2026-12-18
---

A JavaScript form submit keeps the visitor on the page: you stop the browser's normal post, send the fields with fetch, and show your own message when the answer comes back. WebfreeForm accepts both FormData and JSON from fetch, and answers in JSON when you ask for it. This page covers both formats, the full response shape, every error the API can return, and a complete example with a timeout, a disabled button and a message that screen readers announce.

## When You Get JSON Back

We answer with JSON when either of these is true:

- the request body is JSON (`Content-Type: application/json`), or
- the request has an `Accept: application/json` header.

Otherwise a successful post gets a 303 redirect, which is what a normal HTML form wants. So when you send FormData from JavaScript, always add the Accept header. Without it, fetch follows the redirect to an HTML thank-you page on another site, and your code gets an error or a page of HTML instead of JSON.

Errors are JSON whatever you sent. The one exception is the monthly limit: a plain HTML post (no JSON asked for) gets a short HTML page with status 429, so a visitor without JavaScript sees a readable message.

## Submit A Form Without A Page Refresh Using FormData

FormData is the simplest option. It reads every named field from the form, including the hidden access key, checkbox groups and the captcha token if you use one:

```js
const form = document.querySelector("#contact-form");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = new FormData(form); // includes the hidden access_key input

  const response = await fetch("https://api.webfreeform.com/submit", {
    method: "POST",
    headers: { Accept: "application/json" },
    body: formData,
  });
  const result = await response.json();
  console.log(result.success ? "Sent" : result.message);
});
```

Don't set Content-Type yourself when sending FormData; the browser adds the correct multipart boundary. If you set it by hand, the boundary is missing and the body can't be read.

## Sending JSON

```js
const form = document.querySelector("#contact-form");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));

  const response = await fetch("https://api.webfreeform.com/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ access_key: "YOUR_ACCESS_KEY", ...data }),
  });
  const result = await response.json();
  console.log(result.success ? "Sent" : result.message);
});
```

JSON suits forms whose data you build in code, such as a multi-step wizard or a React state object. In a JSON body, arrays are joined like checkboxes (`["a", "b"]` becomes `a, b`), nested objects are stored as JSON text, numbers and booleans become text, and null values are skipped. The body must be a JSON object; an array or a bare string gets a 400.

Note that `Object.fromEntries(new FormData(form))` keeps only the last value of repeated fields such as checkboxes. If your form has those, send FormData directly, or collect the values with `formData.getAll("services")` and send an array.

## Success Response

Status 200:

```json
{
  "success": true,
  "message": "Form submitted successfully",
  "data": { "name": "Ada", "email": "ada@example.com", "message": "Hello!" },
  "body": {
    "message": "Form submitted successfully",
    "data": { "name": "Ada", "email": "ada@example.com", "message": "Hello!" }
  }
}
```

- The data object holds the fields we received, without reserved fields such as the access key.
- The same content is repeated under body for code written against the Web3Forms response shape. Check success and you are compatible with both.
- "Submitted" means the submission is safely queued. The email is sent a moment later.

The same success answer is returned when the honeypot catches a bot (then data is empty) and when the content filter marks a message as spam. Bots are not told they were caught.

## Error Responses

Errors always have this shape:

```json
{ "success": false, "message": "Invalid access key. Copy it again from your dashboard." }
```

| Status | Message | Cause |
|---|---|---|
| 400 | `Missing access_key. Add a hidden access_key field to your form.` | No key in the body or URL. |
| 400 | `Invalid access key. Copy it again from your dashboard.` | The key is not a UUID. |
| 400 | `Invalid access key. No form uses this key, so check it against the key on your form's Setup page.` | No form has this key. |
| 400 | `The form has no fields to send.` | Only reserved fields were sent. |
| 400 | `Too many fields (max 100).` | More than 100 distinct field names. |
| 400 | `Invalid JSON body.` | The JSON could not be parsed. |
| 400 | `JSON body must be an object.` | The JSON was an array, string or number. |
| 400 | `Unsupported content type. Send JSON, urlencoded or multipart form data.` | Any other `Content-Type`. |
| 400 | `Captcha verification failed. Please complete the captcha and try again.` | The form requires a captcha and the token is missing, expired or invalid. |
| 400 | `Captcha is enabled for this form but not set up correctly. Contact the site owner.` | The captcha secret saved for the form can't be used. |
| 403 | `This form is not accepting submissions right now.` | The form is paused or blocked. |
| 403 | `This form only accepts submissions from its allowed websites.` | The form has allowed domains and the request sent no `Origin` or `Referer`. |
| 403 | `This website is not allowed to use this form. Add it to the form's allowed domains.` | The page's domain is not on the form's allowed domains list. |
| 410 | `This form was deleted, so the message was not sent. If it's your form, you can restore it from your WebfreeForm dashboard.` | The form, or its owner's account, was deleted less than 30 days ago. Restoring it brings back the same key. |
| 410 | `This form was deleted for good, so the message was not sent. Its owner needs to make a new form and use its access key.` | The form was deleted more than 30 days ago. |
| 413 | `Request body is too large.` | URL-encoded or JSON body over 1 MB, or a multipart body over 10 MB. |
| 413 | `The submission is too large.` | All field names and values together come to more than 64,000 bytes. |
| 429 | `Too many requests. Please wait a while and try again.` | A rate limit was hit. The response has `Retry-After: 60`. |
| 429 | `This form has reached its monthly submission limit, so your message was not sent. Please try again next month or contact the site owner another way.` | The account used its monthly submissions. `Retry-After` gives the seconds until the 1st of next month (UTC). |
| 500 | `Something went wrong on our side. Please try again.` | An unexpected server error. Safe to retry. |

Every message above is written for visitors, so you can show the message as it is. You can also map the status to your own wording:

- **400** usually means a setup problem on your page (wrong key, missing field) or a captcha that needs doing again. Show the message, and log it to the console so you see it while testing.
- **403** means the form is paused or your domain isn't on the allowed list. Visitors can't fix it, so offer another way to reach you.
- **413** only happens with very large bodies. Ask the visitor to shorten the message.
- **429** means slow down. The rate limit clears within a minute; the monthly limit clears on the 1st of next month.
- **500**, or no answer at all, is worth one more try.

Browsers don't let a script on your site read the Retry-After header of our responses, because it isn't exposed to cross-origin requests. Treat a "Too many requests" answer as "try again in a minute".

If your form uses a captcha, reset the widget after each attempt (for example `turnstile.reset()`), because a token works only once. See [Cloudflare Turnstile](/docs/features/turnstile).

## A Complete JavaScript Form Submit Example

This form works without JavaScript (normal post and redirect) and is enhanced when JavaScript is available. It disables the button while sending, gives up after 15 seconds, and writes every outcome into a live region:

```html
<form id="contact-form" action="https://api.webfreeform.com/submit" method="POST">
  <input type="hidden" name="access_key" value="YOUR_ACCESS_KEY" />
  <label for="cf-email">Email</label>
  <input id="cf-email" type="email" name="email" autocomplete="email" required />
  <label for="cf-message">Message</label>
  <textarea id="cf-message" name="message" required></textarea>
  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" autocomplete="off" />
  <button type="submit">Send</button>
  <p id="cf-status" role="status" aria-live="polite"></p>
</form>

<script>
  const form = document.getElementById("contact-form");
  const status = document.getElementById("cf-status");
  const button = form.querySelector("button[type=submit]");

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (button.disabled) return; // already sending

    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    status.textContent = "Sending...";

    try {
      const response = await fetch(form.action, {
        method: "POST",
        headers: { Accept: "application/json" },
        body: new FormData(form),
        signal: AbortSignal.timeout(15000),
      });

      let result;
      try {
        result = await response.json();
      } catch {
        result = { success: false, message: "Unexpected answer from the server. Please try again." };
      }

      if (response.ok && result.success) {
        form.reset();
        status.textContent = "Thanks! Your message has been sent.";
      } else if (response.status === 429) {
        status.textContent = result.message || "Too many attempts. Please wait a minute and try again.";
      } else if (response.status >= 500) {
        status.textContent = "Something went wrong on our side. Please try again in a moment.";
      } else {
        status.textContent = result.message;
        console.warn("Form error", response.status, result.message);
      }
    } catch (error) {
      status.textContent =
        error.name === "TimeoutError"
          ? "This is taking too long. Please check your connection and try again."
          : "We could not reach the server. Please check your connection and try again.";
    } finally {
      button.disabled = false;
      button.removeAttribute("aria-busy");
      // window.turnstile?.reset(); // if the form uses Turnstile
    }
  });
</script>
```

### Why Each Part Is There

The action and hidden key stay in the HTML. If the script fails to load, the form still posts the normal way. The script reads the endpoint from the form's action, so there is only one place to change it.

The button is disabled while sending. A second click would send the same message twice. The early return covers a fast double press, and the finally block turns the button back on whether the request worked or not.

AbortSignal.timeout gives up after 15 seconds. A fetch with no time limit can hang on a poor mobile connection, leaving the visitor staring at "Sending...". When the timer runs out, fetch throws an error named TimeoutError, which you can tell apart from a network failure. Pick a limit that suits your visitors' connections. If you also want a cancel button, create an AbortController, pass its signal, and call its abort method from the button; `AbortSignal.any()` combines both signals in current browsers.

The JSON parse has its own try. Our answers are always JSON when you send the Accept header, but a proxy, a captive Wi-Fi portal or a browser extension can return something else. Parsing defensively means the visitor sees a message instead of nothing.

The status paragraph is a live region. With role status and aria-live polite, screen readers announce "Sending...", then the result, without moving focus. Keep the paragraph in the page from the start; a live region added at the same moment as its text is often not announced.

Messages differ by outcome. Success clears the form. Errors keep what the visitor typed, so they can fix one field and send again without retyping a long message. Put together, the form is only ever in one of four states: idle, sending, sent or error.

<figure class="wff-figure"><img src="/images/docs/forms/javascript/javascript-form-submit-states-1600.webp" srcset="/images/docs/forms/javascript/javascript-form-submit-states-800.webp 800w, /images/docs/forms/javascript/javascript-form-submit-states-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="JavaScript form submit states: idle, sending, then sent, or error and back to idle so the visitor can retry" width="1600" height="900" loading="lazy" decoding="async"><figcaption>The four states of the example form. An error sends it back to idle with the visitor's text kept, ready to try again.</figcaption></figure>

## Sending Extra Data From JavaScript

You can add fields that are not in the form before sending:

```js
const formData = new FormData(form);
formData.set("subject", `New enquiry about ${form.topic.value}`);
formData.set("Page", location.pathname);
```

The subject field sets the email subject line; the page field arrives as ordinary content. The [hidden form fields reference](/docs/forms/reserved-fields) lists the names with special meaning.

## Redirect After A JavaScript Submit

When you ask for JSON there is no redirect, and the redirect field is ignored. To send the visitor to a thank-you page, navigate yourself after a success:

```js
if (result.success) window.location.href = "/thanks";
```

See [redirect after form submit](/docs/forms/redirects) for the rules that apply to plain HTML posts.

## CORS

The endpoint accepts cross-origin requests from any website (`Access-Control-Allow-Origin: *`), and answers preflight OPTIONS requests, so fetch works from any domain, including localhost. No cookies are involved, so don't send `credentials: "include"`. A JSON body triggers a preflight request first; FormData does not. Both are fine.

Allowed domains are a separate check. CORS lets the browser read our answer; the allowed domains list decides whether we accept the submission at all.

## JavaScript Form Submit FAQ

### Can JavaScript Send An Email Directly?

Not safely. Sending mail needs a secret key or an SMTP login, and anything in client-side JavaScript is visible to every visitor. The browser sends the form to us, and we send the email from our side.

### Does This Work With jQuery Or Axios?

Yes. Any library that can POST FormData or JSON works the same way. Send the Accept header, read the JSON body, and check success.

### Why Do I Get An HTML Page Instead Of JSON?

You sent FormData or URL-encoded data without the Accept header, so we answered with a redirect for a normal form. Add `Accept: application/json`.

### Why Does The Same Message Arrive Twice?

The submit handler probably ran twice, for example because the button wasn't disabled or the listener was attached twice. Disable the button while a request is in flight, as in the example.

## Related

- [HTML form to email](/docs/frameworks/plain-js): the same script in a complete plain-HTML page.
- [Hidden form fields reference](/docs/forms/reserved-fields) for subject, replyto, from_name and the captcha tokens.
- [Form submission API reference](/docs/reference/submit-api) for every limit and the order of checks.
- [Spam protection](/docs/features/spam-protection) and [FAQ and troubleshooting](/docs/help/faq).
