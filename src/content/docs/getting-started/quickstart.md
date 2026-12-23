---
title: Add A Contact Form To Your Website
description: Add a contact form to a website in three steps. Get a free access key, paste plain HTML into your page and send a test. No server code or SDK.
section: Getting started
order: 1
navTitle: Quick Start
seoTitle: "Add A Contact Form To A Website In 3 Steps | WebfreeForm"
updated: 2026-12-23
---

You can add a contact form to a website in about five minutes with WebfreeForm: get an access key, paste a short block of HTML into your page and send yourself a test. You keep your own markup and styling. We store each submission and email it to the addresses you have verified, so there is no SDK to install and no server code to write.

## What You Need

- A page where you can edit or paste HTML. That covers hand-written sites, static site generators such as Hugo, Jekyll, Eleventy and Astro, and frameworks such as React, Next.js, Vue and Svelte.
- An email address that will receive the messages.
- Nothing else. The form posts straight from the visitor's browser to our endpoint, so your site does not need a server, a database or an email provider account.

If your site is a folder of HTML files on GitHub Pages, Netlify, Vercel, Cloudflare Pages or an S3 bucket, the [static site contact form guide](/docs/getting-started/static-site-contact-form) explains why that setup needs a form backend in the first place.

With those ready, the setup takes three steps, and each has its own section below: get an access key, paste the form into your page, then send yourself a test.

<figure class="wff-figure"><img src="/images/docs/getting-started/quickstart/contact-form-quickstart-three-steps-1600.webp" srcset="/images/docs/getting-started/quickstart/contact-form-quickstart-three-steps-800.webp 800w, /images/docs/getting-started/quickstart/contact-form-quickstart-three-steps-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Three steps to add a contact form to a website: get an access key, paste the form, send a test" width="1600" height="900" loading="lazy" decoding="async"><figcaption>The whole quick start: one key, one block of HTML, one test message.</figcaption></figure>

## 1. Get An Access Key

1. [Get a free access key](https://app.webfreeform.com/login?signup=1) by signing up with your email address. We send you a sign-in link, so there is no password to remember.
2. Click the link. Your email address is now verified.
3. Create a form in the dashboard and copy its **access key**. It is a UUID, for example `6f1c2a9e-...`.

The access key only tells us which form a submission belongs to. It is safe to put in public HTML: it cannot be used to read your submissions or change your settings. Anyone who views your page source can see it, and that is expected.

> Notifications only go to addresses you have verified. The address you signed up with counts as verified.

Each form has its own key, its own settings and its own list of recipients. If you run two sites, or want sales enquiries and support requests in different inboxes, create two forms.

## 2. Add The Contact Form To Your Page

Paste this anywhere in your HTML and replace `YOUR_ACCESS_KEY` with the key you copied:

```html
<form action="https://api.webfreeform.com/submit" method="POST">
  <input type="hidden" name="access_key" value="YOUR_ACCESS_KEY" />

  <label for="name">Name</label>
  <input id="name" type="text" name="name" autocomplete="name" required />

  <label for="email">Email</label>
  <input id="email" type="email" name="email" autocomplete="email" required />

  <label for="message">Message</label>
  <textarea id="message" name="message" rows="5" required></textarea>

  <!-- Honeypot: real visitors never see or fill this -->
  <input type="checkbox" name="botcheck" class="hidden" style="display:none" tabindex="-1" autocomplete="off" />

  <button type="submit">Send message</button>
  <p><small>Form by <a href="https://webfreeform.com" target="_blank" rel="nofollow noopener">WebfreeForm</a></small></p>
</form>
```

Three things make it work:

- The form's action points at our submit endpoint and its method is POST.
- The hidden access key field carries your key.
- Every input you want to receive has a name. Inputs without a name are ignored, which is the most common reason a field goes missing from the email.

The other lines are there for your visitors. Each label is tied to its input, so screen readers announce it and a tap on the label focuses the field. The email type makes phones show an @ keyboard and makes the browser check the address before it sends anything. The required attribute stops an empty form from being sent. The hidden checkbox is a honeypot: people never see it, simple bots fill it in, and we quietly drop anything that arrives with it ticked. The last line inside the form is a small link that says it runs on WebfreeForm.

Style the form however you like. WebfreeForm never touches your markup or CSS, so the form looks like the rest of your site. The [HTML contact form guide](/docs/forms/html-forms) goes through every attribute and adds browser validation tips.

## 3. Send A Test Submission

1. Open the page in your browser, fill in the form and press **Send message**.
2. The browser goes to a thank-you page. You can use your own page instead; see [redirect after form submit](/docs/forms/redirects).
3. Within a few seconds the submission appears in your dashboard and an email arrives in your inbox.

When you reply to that email, your reply goes to the visitor, because we set the Reply-To header to the address they typed in the email field.

Testing from your own machine works too. Pages served from localhost are always accepted, even after you restrict the form to your own domains.

## What Happens When Someone Presses Send

The browser posts the fields to our endpoint. Before anything is saved, we run a short list of checks in a fixed order:

1. A per-IP rate limit, so one address cannot flood your form.
2. The access key: it must look like a UUID and match an active form.
3. Allowed domains, if you have listed any.
4. The honeypot. If it is filled in, we answer as if all went well and store nothing.
5. Your monthly allowance.
6. A captcha, if you have turned one on for the form.

A submission that passes is queued, and the visitor gets an answer straight away. A moment later it is saved to your dashboard and one email goes to each verified recipient on the form. If the content filter flags it, it is saved in the Spam tab and not emailed. The [form submission API reference](/docs/reference/submit-api) lists every step and every response.

## Make The Form Yours

A few optional fields change how the email looks and where the visitor ends up. Add them as hidden inputs:

```html
<input type="hidden" name="subject" value="New enquiry from example.com" />
<input type="hidden" name="from_name" value="Example website" />
<input type="hidden" name="redirect" value="https://example.com/thanks" />
```

- The subject field sets the email subject line.
- The from name field sets the sender name you see in your inbox.
- The redirect field sends visitors to your own thank-you page. It must be a full URL on the same site as the form.

The [hidden form fields reference](/docs/forms/reserved-fields) covers each one. You can also set a default subject, a sender name and a saved redirect in the form's settings, so you don't have to repeat them in every page.

To send notifications to more people, add their addresses in the form's **Email notifications** settings. Each address gets a verification email and only receives submissions once it is confirmed. The Free plan allows up to 2 verified recipients per form; Pro allows 5.

## Before You Go Live

- List your domain under **Allowed domains** in the form's settings. Submissions from other sites are then refused. Localhost keeps working for tests.
- Keep the honeypot, and add a captcha such as [Cloudflare Turnstile](/docs/features/turnstile) if spam still gets through. The [spam protection guide](/docs/features/spam-protection) compares the options.
- Send a test from the live site, not only from your computer, after the page is deployed.
- Check your junk folder for the first notification and mark it "Not spam" if it landed there.
- Know your allowance. The Free plan includes 500 submissions a month across all your forms, and keeps submissions for 30 days.

## Nothing Arrived?

- Check the dashboard first. If the submission is in the Spam tab, the content filter flagged it. Spam is stored but never emailed. Messages with more than three links, or with common spam phrases, are flagged.
- Check your junk folder. Mark the first notification as "Not spam" so your mail provider learns to trust it. [Contact form emails going to spam](/docs/help/emails-in-spam) has the full list of fixes.
- Look at the response. If something is wrong with the request you get a JSON error such as `{"success":false,"message":"Invalid access key. Copy it again from your dashboard."}`. Open your browser's developer tools, switch to the Network tab and submit again to see it.
- Check the field names. A field with no name attribute never reaches us. If the email arrives but a field is missing, that is the usual cause.
- Check the allowed domains. If you listed `example.com` but the form lives on `shop.example.org`, the request is refused with a 403 and the message "This website is not allowed to use this form. Add it to the form's allowed domains."

The [FAQ and troubleshooting](/docs/help/faq) page lists every message and what it means.

## Quick Start FAQ

### Do I Need A Server Or Any Backend Code?

No. The browser sends the form to our endpoint directly. That is why the same block of HTML works on a static host, a site builder that accepts custom HTML, or a full framework app.

### Is It Safe To Put The Access Key In My HTML?

Yes. The key can only be used to send submissions to your form. It cannot read submissions, change settings or send email to anyone you have not verified. If someone abuses it, pause the form, add allowed domains or create a new form with a fresh key.

### Can I Submit Without Reloading The Page?

Yes. Send the same fields with JavaScript and ask for JSON back. [JavaScript form submit](/docs/forms/javascript) has a complete example with loading states and error messages.

### What Does It Cost?

The Free plan includes 500 submissions a month across all your forms, up to 2 verified recipients per form and 30 days of stored submissions. See [pricing](/pricing) for the other plans.

## Next Steps

- Turn on a captcha or limit the form to your own domains in [Spam protection](/docs/features/spam-protection).
- Learn which inputs work and how checkboxes are handled in the [HTML contact form guide](/docs/forms/html-forms).
- Follow the guide for your stack: [plain HTML](/docs/frameworks/plain-js), [React](/docs/frameworks/react), [Next.js](/docs/frameworks/nextjs), [Astro](/docs/frameworks/astro), [Vue](/docs/frameworks/vue), [Nuxt](/docs/frameworks/nuxt), [Svelte](/docs/frameworks/svelte), [Hugo](/docs/frameworks/hugo), [Jekyll](/docs/frameworks/jekyll) or [Eleventy](/docs/frameworks/eleventy).
