---
title: Form Submissions Dashboard
description: Read, search, filter and export form submissions in the WebfreeForm dashboard, star, archive and annotate them, track leads, and see how long submissions are kept on each plan.
section: Features
order: 4
navTitle: Dashboard
seoTitle: "Form Submissions Dashboard And Retention | WebfreeForm"
updated: 2026-12-20
---

The WebfreeForm form submissions dashboard is where you create forms, copy access keys and read everything people send you. Every accepted submission is stored there as well as emailed, so you can search it, star or archive it, add notes for your team, move it out of spam or export it to CSV or JSON until your plan's retention period ends.

This page walks through each screen in the order you meet it, then explains how long submissions are kept and what happens when they expire.

## Signing In

There are no passwords. Enter your email on the [sign-in page](https://app.webfreeform.com/login) and we send you a one-time link that works for 15 minutes. Signing up and signing in are the same flow, so a new address gets a new account. If the Google button is shown, you can sign in with Google instead.

Under **Security** in your account you can see the sign-in methods linked to your account and the sessions where you are signed in, and sign out of other devices.

## The Dashboard Home

The first screen shows four tiles for the current calendar month (UTC):

| Tile | What it counts |
|---|---|
| Submissions | Clean submissions this month, with a bar against your plan limit (500 on Free) |
| Spam caught | Submissions the filter moved to Spam this month |
| Forms | All your forms, and how many are active |
| Linked emails | Addresses on your account, and how many are verified |

Below the tiles are your first five forms, in the same order as the **Forms** page, with the time of each one's last submission, and a short set of links to the docs. A new account with no forms sees a **Create your first form** prompt instead.

## Forms And Access Keys

The **Forms** page lists every form with its access key, creation date, submission count and status. Every plan allows unlimited forms. Choose **New form**, give it a name, pick who gets the emails, and you get an access key straight away. You can also add a website URL; it is only there for your reference.

Each form has its own access key, settings and submissions. A common setup is one form per website or per purpose, for example "Contact" and "Newsletter", so the two never mix in one inbox.

New forms appear at the top until you change the order. To move a form, drag the handle that appears at the left of its row when you hover over it, or focus the handle and press the up and down arrow keys. On a phone, use **Move up** and **Move down** in the row's menu. The order is saved to your account, so it is the same on every device, and the dashboard home follows it. Once you have set an order, a form you create later goes to the bottom of the list.

Opening a form shows four tabs:

1. **Setup** has the access key with a copy button, ready-to-paste code for your stack, a **Send test submission** button that posts a sample through the real endpoint, and the list of [websites that use the form](#where-a-form-is-used).
2. **Settings** holds everything you can change about the form (covered below).
3. **Submissions** is the inbox for that form.
4. **Integrations** is where you add webhooks, Slack, Discord and Google Sheets, and where the delivery log lives. Telegram is listed too and marked coming soon. See [webhooks and integrations](/docs/features/webhooks).

### Where A Form Is Used

The **Where this form is used** card on the Setup tab lists the websites that have sent something to the form, with the number of messages, when the last one came in and how many submissions were turned away. Messages sent from localhost or with the **Send test submission** button are listed separately from your real sites. Spam is left out of the counts.

A website appears after its first submission. A plain HTML form only contacts us when someone presses send, so we can't list a page that nobody has used yet. The site's name comes from the browser's `Origin` or `Referer` header, which a script can fake.

Two kinds of site are marked, and the form's other tabs show a notice until you deal with them:

- **New site:** a second website started using your access key in the last 14 days. Press **It's mine** if you put it there. If you didn't, add your own domains under **Settings > Allowed domains**, and every other site is turned away.
- **Not allowed:** the form has allowed domains and this website isn't one of them. **Allow** adds it to the list, and **Ignore** hides the notice.

## Reading Submissions In The Inbox

The **Submissions** tab has two folders, **Inbox** and **Spam**. Both list the newest submissions first, 50 at a time, with a **Load more** button at the bottom. A small dot marks submissions you haven't opened.

An **Insights** card at the top shows how many submissions the form received each day for the last 30 days, with its top countries and sources. Click its heading to fold it away; the dashboard remembers your choice in this browser. [Insights and source tracking](/docs/features/insights) explains the numbers.

The **Columns** menu picks which of your form's fields show as columns, which helps when a form has many fields. At first you see up to four, with name, email, subject, message and phone ahead of the rest. **Show all** turns every field on and **Reset to default** goes back to the first four. Your choice is saved for each form in this browser, so another device or browser starts from the default.

Click a row to open the full submission in a side panel. You see every field the visitor sent, in the order they sent it, plus a few details:

- the date and time it arrived,
- the visitor's country, as reported by Cloudflare,
- the page it was sent from, when the browser told us,
- where the visitor came from: UTM tags and the referring site, when we know them (see [Insights](/docs/features/insights)),
- the visitor's IP address, if the form records it,
- the submission ID,
- any files the visitor uploaded, with a download link for each.

The IP address is off by default. For rate limiting we keep only a keyed hash of it, which can't be turned back into the address, and the panel shows "Not recorded". Turn on **Show visitor IP** in the form's settings to store the address with each new submission; older submissions stay without one. If the visitor gave an email address, a **Reply** button opens your mail app with their address filled in.

A file link goes through the dashboard, which hands your browser a fresh download link that works for five minutes, so a copied link stops working soon after.

Field values are always shown as plain text. If someone types HTML or a script into your form, it appears as harmless characters and never runs in the dashboard.

### Star, Archive And Unread

Next to the folders, the Inbox has four views: **All**, **Unread**, **Starred** and **Archived**. **All** shows everything you haven't archived.

- **Star** a submission to find it again later. Use the star at the end of a row, the star in the open submission, or tick rows and choose **Star** in the bar that appears.
- **Archive** moves a submission out of the inbox without deleting it. It stays in the **Archived** view, keeps its retention date and still counts towards the form's total. **Move to Inbox** brings it back.
- **Mark as unread** puts the dot back, for example when you want a teammate to look at it.

With a submission open, press J and K to move to the next or previous one, S to star it and E to archive it. The Spam folder has no archive; spam is deleted on its own schedule.

### Searching And Filtering Submissions

The search box finds a word or phrase of up to 40 characters in a submission's fields, email address or subject. **Filters** opens a row of extra filters that combine with the search and with each other:

| Filter | What it matches |
|---|---|
| Date | Today, the last 7 days, the last 30 days, or a custom range (both days included) |
| Field and Contains | One field, picked from the fields in the loaded submissions, containing some text. Leave the text empty to match any submission where that field has a value. |
| Lead status | One status, or submissions with no status |
| Assignee | One person in the workspace, or unassigned submissions |

Search and filters look through the most recent 2,000 submissions in the folder at a time (a date range picks which 2,000). If nothing matches there and older submissions exist, a **Search older** button carries on through the next 2,000. The **Unread** and **Starred** views work the same way.

### Notes For Your Team

Open a submission and write in **Notes** to leave a message for whoever looks at it next, such as "Called back, no answer". A note can be up to 2,000 characters and a submission can have up to 100 notes. Only people in your workspace see notes; they are never emailed or sent to integrations, and they are deleted with the submission.

Everyone in the workspace can add notes. The owner and admins can delete any note; members can delete only their own.

### Tracking Leads

If a form collects enquiries or quote requests, use the **Lead** section of an open submission to keep track of each one:

- **Status**: New, Contacted, Qualified, Won or Lost.
- **Assignee**: you or anyone in your team.
- **Follow up**: a date. The dashboard marks it as overdue once it has passed.

The status shows as a coloured label in the list, next to the follow-up date, and the **Lead status** and **Assignee** filters find them again. The owner and admins change these; members see them read-only.

### Editing A Submission

The owner and admins can correct a submission, for example a mistyped email address. Open it, choose the pencil button, change the values and save. You can change values but not add or remove fields, and the same size limits apply as when the form was sent (10,000 characters per value, 64 KB in total).

Each edit records the time, shown as **Edited** in the details, and adds a note such as "Edited by Sam: email, phone". The note names the fields that changed, never the old or new values. If you edit the `email` or `name` field, the list and the **Reply** button use the new value.

### Spam, Not Spam And Delete

Every submission has **Mark as spam** (in the Inbox) or **Not spam** (in the Spam folder). Moving a message updates the counts on the form straight away. Submissions in Spam show the reason the filter flagged them, such as "4 links", "Blocked domain mailinator.com" or "Sent too fast", and a note that they were not emailed. The [spam protection guide](/docs/features/spam-protection#content-filter-for-contact-form-spam) lists every rule. A message you mark as Not spam is moved to the Inbox but not emailed after the fact.

To delete, open one submission and choose **Delete**, or tick up to 100 rows and delete them together. Deleted submissions are gone at once; there is no bin.

## Exporting To CSV Or JSON

**Export** downloads the folder you are looking at, Inbox or Spam, as a CSV or JSON file. Archived submissions are included. Before it downloads you choose:

- **Format**: CSV for spreadsheets, or JSON for your own scripts.
- **Rows**: the whole folder, up to 10,000 submissions, or only the rows you ticked in the list (up to 100). If you have rows ticked, they are picked for you.
- **Fields**: every field, or only the ones you tick. Fields you pick come out in the order the list shows them.

The file always starts with the submission ID, the time it arrived, the visitor's email and the subject, then one column per field, newest submission first. A Spam export adds the reason each one was flagged.

Values that start with `=`, `+`, `-` or `@` could run as formulas when a spreadsheet opens the file, so they are prefixed with an apostrophe. The file starts with a byte-order mark, so Excel reads accents and non-Latin text correctly.

A JSON file holds one object per submission with its ID, time, email, subject, whether it is starred or archived, its lead status, its source and its fields. Values are exactly as stored, with no apostrophes added. A JSON export stops at 20 MB and says `"truncated": true` if submissions were left out.

Export is on every plan, up to 20 exports an hour per account, CSV and JSON together. Past that, the dashboard asks you to try again later.

## How Long Submissions Are Kept

Retention is how long a submission stays in your form submissions dashboard before it is deleted automatically. It depends on your plan and, if you choose, on the form:

| Plan | Inbox | Spam |
|---|---|---|
| Free | 30 days | 7 days |
| Pro and Agency | 1 year, or forever if a form chooses it | 30 days |

Your plan's default is also its maximum. In a form's **Data retention** settings you can keep the plan default or choose a shorter period. On Free the choices are 7 or 30 days. The list also has 90 days, 1 year and 3 years, but only the periods up to your plan's maximum can be selected.

A few rules follow from how this is built:

- The clock starts when the submission arrives, not when you read it.
- Spam is never kept longer than the inbox. If a form keeps submissions for 7 days, its spam also goes after 7 days.
- Moving a submission between folders moves it onto that folder's period, still counted from its arrival. On Free, marking a 10-day-old message as spam means it is deleted at the next clean-up, because it is already past 7 days.
- Changing a form's retention re-dates the submissions already stored. Shortening it can delete older submissions within minutes.

A clean-up job runs every five minutes and removes what has expired. Deleted submissions cannot be restored, so export anything you want to keep before it expires.

<figure class="wff-figure"><img src="/images/docs/features/dashboard/dashboard-submissions-retention-timeline-1600.webp" srcset="/images/docs/features/dashboard/dashboard-submissions-retention-timeline-800.webp 800w, /images/docs/features/dashboard/dashboard-submissions-retention-timeline-1600.webp 1600w" sizes="(min-width: 768px) 720px, 100vw" alt="Form submissions dashboard retention timeline on the Free plan: a submission arrives, spam is deleted on day 7, inbox submissions on day 30, with Export CSV to keep a copy" width="1600" height="900" loading="lazy" decoding="async"><figcaption>On Free, both clocks start when the submission arrives: spam goes after 7 days, inbox submissions after 30. Export to CSV before then to keep a copy.</figcaption></figure>

## Form Settings

The **Settings** tab is split into sections, each with its own Save button:

| Section | What you set |
|---|---|
| General | Name, website URL, **Redirect after submit**, and a switch to pause the form |
| Email notifications | Recipients (up to 2 verified addresses on Free, 5 on Pro), default subject and **From name** |
| Spam protection | **Block spam**, **Honeypot**, captcha provider, secret key and reCAPTCHA minimum score |
| Allowed domains | The sites that may post to the form, and **Allow server-side posts** |
| Data retention | How long submissions are kept, up to the plan maximum |
| Autoresponder | The email back to the visitor: subject, message, From name, Reply-to address and a daily limit. It needs a captcha on the form. See [Autoresponder](/docs/features/autoresponder). |
| Files and fields | **Accept file uploads** (up to 5 files and 10 MB per submission) and whether the `webhook` field is allowed. Both are off until you switch them on. See [File uploads](/docs/features/file-uploads). |
| Danger zone | Duplicate or delete the form |

All of these work on every plan, including Free. Saving a section clears the cached copy of the form that the submit endpoint reads, so changes apply straight away.

Pausing a form makes the submit endpoint answer `403 This form is not accepting submissions right now.` Submissions already received stay where they are. Duplicating a form copies its settings, recipients and saved captcha secret under a new access key, without the submissions. Deleting a form stops its access key at once. For 30 days you can restore it under **Forms > Recently deleted**, with its settings, its submissions and the same access key, so the sites that use it work again without changes. After that the form and its submissions are removed for good. Before you delete, the confirm box shows whether a website sent the form messages in the last 30 days.

The [spam protection guide](/docs/features/spam-protection) explains each switch in that section, and [email notifications](/docs/features/email-notifications) covers recipients and the From name.

## Linked Emails

**Linked emails** in the sidebar lists every address that can receive notifications. An address is **Pending** until someone clicks the confirmation link we send it, then **Verified**. Addresses that bounced or unsubscribed are marked too, and you can send a confirmation again from the same page.

## Monthly Usage

The Free plan includes 500 submissions a month across all your forms. We email the account owner when usage reaches 80% and again at 100%. After that, the submit endpoint answers `429` until the 1st of the next month (UTC). Spam does not count towards the limit. The **Billing** page in your account shows submissions used, spam caught and emails sent this month. See [pricing](/pricing) for the limits on each plan.

## Deleting Your Account

You can delete your account under **Security** in your account settings by typing your account email to confirm. Your forms stop accepting submissions at once and you are signed out everywhere. The dashboard states that your data is permanently removed after a 30-day grace period, and you can contact us within those 30 days if you change your mind.

## API Keys And Teams

Create API keys under **Account → API keys** to read or create submissions from your own server. Each key is shown once. See the [Submissions API](/docs/reference/submissions-api).

On Free you can invite up to 3 people to your team, besides yourself. Pro raises this to 5 and Agency to 20. Admins manage forms, settings and integrations, and can star, archive, edit and track submissions. Members read submissions and add notes. If you belong to more than one team, switch between them from the sidebar.

## Paid Plans And Billing

The account owner buys a paid plan under **Account → Billing**. Pick Pro or Agency, billed monthly or yearly, and pay on a Dodo Payments checkout page. If you already pay for a plan, you can switch to the other plan or billing period there. The switch applies at once: you're charged the difference for the rest of the period, or credited if the new plan costs less. You can cancel at any time. The plan stays on until the end of the period you paid for, and you can undo the cancellation before then. **Invoices and card** opens Dodo's billing portal, where you update your card and download invoices.

## Questions About The Dashboard

### Can I Get A Submission Back After It Expires?

No. Expired and deleted submissions are removed from the database and there is no backup you can restore from. Export to CSV first.

### Why Is A Submission In The Dashboard But Not In My Email?

It may have been flagged as spam, which is stored but never emailed, or the email may have gone to your junk folder. [Contact form emails going to spam](/docs/help/emails-in-spam) covers the second case.

### Does Reading A Submission Change Anything?

Opening one marks it as read and clears its dot. Nothing else changes, and its retention date stays the same.

## Related

- [Spam protection](/docs/features/spam-protection)
- [Insights and source tracking](/docs/features/insights)
- [Field reference](/docs/forms/reserved-fields)
- [Data handling reference](/docs/help/security-privacy)
- [FAQ and troubleshooting](/docs/help/faq)
