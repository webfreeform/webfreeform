---
title: HTML File Upload Forms
description: Accept files in an HTML file upload form with input type=file and multipart/form-data. Limits, allowed types, the client script uploader, download links and security.
section: Features
order: 5
navTitle: File Uploads
seoTitle: "HTML File Upload Forms And Limits | WebfreeForm Docs"
updated: 2026-12-14
---

An HTML file upload form needs an `<input type="file">`, `method="POST"` and `enctype="multipart/form-data"`. Point it at WebfreeForm and the files are stored for you, listed in the dashboard and linked from the notification email. This page covers turning uploads on, the limits and allowed types, the optional client script uploader, how download links work, and what happens to the files afterwards.

## Turn On File Uploads For A Form

Uploads are off for every form until you switch them on, so nobody can use a public access key as free file hosting.

1. Open the form in the dashboard and go to **Settings**.
2. Turn on **File uploads** and save.

While uploads are off, a form that sends files still works: the text fields arrive and the files are dropped, as if the form had no file input.

File uploads are on every plan, including Free, with the limits below.

## Upload Limits And Allowed File Types

| Limit | Value |
|---|---|
| Files per submission | 5 |
| Size of all files in one submission | 10 MB |
| Storage per account per month | 1 GB on Free, 10 GB on Pro, 20 GB on Agency |
| Kept for | As long as the submission (your form's retention setting) |

Allowed types. We check both the extension and the file's contents:

| Kind | Extensions |
|---|---|
| Images | `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp` |
| Documents | `.pdf`, `.txt`, `.csv` |
| Office files | `.docx`, `.xlsx`, `.pptx` |
| Archives | `.zip` |

Everything else is refused, including programs (`.exe`, `.msi`, `.dmg`, `.apk`), scripts, web pages (`.html`, `.svg`, `.xml`), macro-enabled Office files (`.docm`, `.xlsm`) and disk images (`.iso`, `.img`). A file whose contents don't match its name is refused too, so `invoice.pdf` that is really a program never gets stored. Office files and zip archives are stored but not scanned for malware, and the dashboard marks them **Not scanned**.

## The HTML File Input

A file input is an ordinary form field with `type="file"`. The browser draws a button that opens the visitor's file picker, and on phones it can also offer the camera.

```html
<label for="cv">Your CV (PDF, up to 5 MB)</label>
<input id="cv" type="file" name="cv" accept="application/pdf" required />
```

| Attribute | What it does |
|---|---|
| `name` | The field name the files are listed under in the dashboard. |
| `accept` | A hint for the file picker, such as `image/*`, `.pdf` or `application/pdf`. Visitors can still choose other files. |
| `multiple` | Lets the visitor pick more than one file in the same input. |
| `required` | The browser won't submit the form until a file is chosen. |
| `capture` | On phones, asks for the camera (`user` or `environment`) instead of the file picker. |

`accept` only filters what the file picker shows. We check every file's type again on our side.

Always pair the input with a `<label>` that says which file types and sizes you accept, so visitors know the rules before they pick a file.

## Build An HTML File Upload Form

```html
<form action="https://api.webfreeform.com/submit" method="POST" enctype="multipart/form-data">
  <input type="hidden" name="access_key" value="YOUR_ACCESS_KEY" />

  <label for="name">Name</label>
  <input id="name" name="name" required />

  <label for="photos">Photos (up to 5, 10 MB in total)</label>
  <input id="photos" type="file" name="photos" accept="image/*" multiple />

  <button type="submit">Send</button>
</form>
```

`method="POST"` is required because a `GET` form puts every field in the URL, and files can't go there. `enctype="multipart/form-data"` tells the browser to send each field and each file as its own part of the request. Without it, the browser sends only the file name as text and the file itself never leaves the visitor's computer.

<figure class="wff-figure"><img src="/images/docs/features/file-uploads/html-file-upload-multipart-form-1600.webp" srcset="/images/docs/features/file-uploads/html-file-upload-multipart-form-800.webp 800w, /images/docs/features/file-uploads/html-file-upload-multipart-form-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="HTML file upload: a file input sends a multipart/form-data request with text parts and a file part to a server" width="1600" height="900" loading="lazy" decoding="async"><figcaption>With multipart/form-data, each field and each file travels as its own part of one request.</figcaption></figure>

A missing `enctype` is the most common reason a file upload "works" but no file arrives. If the file name shows up as a text field in your email, check this first.

## Upload Files With JavaScript

To send the form without leaving the page, build a `FormData` from it and post it with `fetch`:

```html
<script>
  const form = document.querySelector("form");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const res = await fetch(form.action, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: new FormData(form),
    });
    const result = await res.json();
    console.log(result.success, result.message);
  });
</script>
```

`FormData` includes the files and sets the multipart content type for you. Don't set a `Content-Type` header yourself: the browser adds a boundary string that the server needs to split the parts, and a hand-written header leaves it out.

JSON is a poor fit for files, because each one would have to be base64 text, about a third larger. The [submissions API](/docs/reference/submissions-api) accepts base64 files for server-to-server use.

## Upload Files Before The Form Is Sent

Our client script can upload each file as soon as the visitor picks it, with a progress bar and a remove button. The form then sends only short file ids, so pressing the submit button doesn't start a long upload. Add the script once and mark the input with `data-advanced="true"`:

```html
<form action="https://api.webfreeform.com/submit" method="POST">
  <input type="hidden" name="access_key" value="YOUR_ACCESS_KEY" />

  <label for="email">Email</label>
  <input id="email" type="email" name="email" required />

  <label for="files">Files (up to 5, 10 MB in total)</label>
  <input id="files" type="file" name="files" data-advanced="true" data-max-files="3" />

  <button type="submit">Send</button>
</form>
<script src="https://webfreeform.com/client/wff.js" async defer></script>
```

| Attribute | What it does |
|---|---|
| `data-advanced="true"` | Turns the input into an uploader. |
| `data-max-files` | At most this many files from this input (up to 5). |
| `data-max-file-size` | A smaller per-file limit, such as `2MB` or `500KB`. The 10 MB total still applies. |
| `data-form-id` | The access key, if the form has no `access_key` field or `/submit/{key}` action. |
| `required` | The form won't send until at least one file has finished uploading. |

How it works:

1. The script asks `GET /upload?file=<name>&type=<type>&size=<bytes>&id=<access_key>` for an upload URL. The answer is `{ "success": true, "url": "...", "fields": {}, "key": "upl_..." }`.
2. It posts the file to that URL. Each URL works once and expires after 30 minutes.
3. It puts the `key` values in a hidden `attachment` field, comma-separated, which goes with the form.

The form doesn't need `enctype="multipart/form-data"` for this, and it works with plain posts and with `fetch`. If the visitor tries to send the form while a file is still uploading, the script stops the submit and asks them to wait. Files uploaded but never sent with a form are deleted after an hour.

The script also adds a hidden `_t` field with the time between the page loading and the form being sent, which the strict [spam filter](/docs/features/spam-protection) uses, and it resets itself when a visitor comes back to the page with the back button. Calling `form.reset()` after a successful `fetch` also clears that form's file list and captcha.

If your site changes pages without a full reload, call `window.WebfreeForm.init()` after each change so the script finds the new forms.

## Load A Captcha With The Client Script

The same script can load Cloudflare Turnstile or hCaptcha for you. Put an element with `data-captcha` and your own site key inside the form:

```html
<div data-captcha="turnstile" data-sitekey="YOUR_TURNSTILE_SITE_KEY"></div>
```

| Attribute | What it does |
|---|---|
| `data-captcha` | `turnstile`, `hcaptcha`, or `true` (hCaptcha, as in Web3Forms markup). |
| `data-sitekey` | Your site key. Required: there is no shared key. |
| `data-theme` | `light`, `dark` or `auto`. |
| `data-lang` | A language code such as `de`. |
| `data-onload` | The name of a global function to call once the captcha has loaded. |
| `data-render="explicit"` | Load the provider's script but leave rendering to your own code. |

Then choose the same provider and paste its secret key in the form's spam settings. See [Cloudflare Turnstile](/docs/features/turnstile) for the full setup.

## Download Links In Email And The Dashboard

Files are never attached to emails. Each notification lists the files with their name, size and a download link that stops working after 7 days. In the dashboard, the submission panel lists the files under **Files** with a download button; each click makes a fresh link that lasts 5 minutes, so a copied link soon stops working.

Downloads are served with headers that stop the browser from running anything in them. Images (PNG, JPEG, GIF, WebP) open in the browser tab. Every other file downloads under its original name, with path characters and hidden direction marks removed.

## What Happens To Uploaded Files

- Each file is stored under a name we generate, never the visitor's file name, in private storage that has no public address.
- Files are kept for as long as their submission. When the submission is deleted, by you or by the form's retention setting, its files are deleted too. Files of submissions in the spam folder go with them.
- Uploaded files count toward the account's monthly storage allowance, even if the submission is later deleted.
- Archives are never unpacked on our side.

## File Upload Errors

| Status | Message | Cause |
|---|---|---|
| 400 | `Too many files. Send at most 5.` | More than 5 files in one submission. |
| 413 | `The files are too large. Send at most 10 MB in total.` | The files add up to more than 10 MB. |
| 400 | `Files like "x.exe" can't be uploaded. ...` | The extension isn't on the allowed list. |
| 400 | `The file "x.pdf" doesn't match its type, or is a type we don't accept.` | The contents don't match the name, or look like a program or web page. |
| 413 | `This form can't take more files this month.` | The account has used its monthly storage. |
| 403 | `This form doesn't accept files.` | `GET /upload` for a form with uploads off. |
| 410 | `This upload link has expired or was already used. Choose the file again.` | An upload URL was reused or is older than 30 minutes. |

A 400 or 413 rejects the whole submission, so the visitor can fix the files and send again. Nothing is stored.

## Questions About File Uploads

### Can I Accept Files On The Free Plan?

Yes. Every plan can turn on file uploads, Free included, with the limits on this page.

### Will The File Be Attached To The Notification Email?

No. The email has a download link for each file instead, because large attachments slow mail down and spam filters distrust them.

### What Size Limit Should My Form Mention?

Use the smallest limit that fits what you ask for. A CV or a signed PDF is rarely more than a few megabytes, while phone photos are often several megabytes each. State the limit in the label and set `data-max-file-size` if you use the client script.

### Do Files Count Toward My Monthly Submissions?

No. A submission with files counts once, like any other. Files only count toward the monthly storage allowance.

## Related

- [HTML contact form](/docs/forms/html-forms)
- [JavaScript form submit](/docs/forms/javascript) for sending forms with `fetch`.
- [Email notifications](/docs/features/email-notifications)
- [Form submission API](/docs/reference/submit-api)
- [Submissions API](/docs/reference/submissions-api) for files sent as base64 from your server.
