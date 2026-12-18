import { htmlEmail, type RenderedEmail } from "./layout";

/** "13 Dec 2026", in UTC so every reader sees the same day as the dashboard. */
export const shortDate = (ms: number) =>
  new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

const messages = (n: number) => (n === 1 ? "1 message" : `${n.toLocaleString("en-US")} messages`);

/** " (site.example/contact)": the page without its scheme, so mail apps show it as text rather than a link. */
const fromText = (page: string | null) => (page ? ` (${page.replace(/^https?:\/\//, "")})` : "");

/**
 * Sent to the owner when a website still posts to a form they deleted (src/server/deletedForms.ts). At most
 * MAX_HIT_EMAILS times per deletion and once a day, so a forgotten page gets noticed without flooding anyone.
 */
export function deletedFormInUseEmail(input: {
  appName: string;
  formName: string;
  deletedAt: number;
  restoreUntil: number;
  /** Submissions turned away since the delete. */
  hits: number;
  /** The latest page on one of the form's own sites that sent one (ownSitePage), or null. */
  from: string | null;
  url: string;
  /** This is the last of these emails for this deletion. */
  last: boolean;
  maxEmails: number;
}): RenderedEmail {
  const subject = `Your deleted form "${input.formName}" is still getting messages`;
  const intro =
    `You deleted the form "${input.formName}" on ${shortDate(input.deletedAt)}, but a website still sends messages to it` +
    `${fromText(input.from)}. We turned away ${messages(input.hits)} since then, and ${input.hits === 1 ? "it was" : "they were"} not saved.`;
  const restore =
    `If you still use this form, restore it. Its access key starts working again within a minute, so the website needs no change. ` +
    `You can restore it until ${shortDate(input.restoreUntil)}.`;
  const meant = "If you meant to delete it, remove the form from the website, or put in the access key of the form that replaced it.";
  const footer = input.last
    ? `This is the last email about this form. You can still restore it until ${shortDate(input.restoreUntil)}.`
    : `You get this email at most ${input.maxEmails} times for each deleted form, and at most once a day.`;
  const text = [intro, "", restore, "", meant, "", `Restore it: ${input.url}`, "", footer].join("\n");
  const html = htmlEmail({ appName: input.appName, paragraphs: [intro, restore, meant], cta: { label: "Restore the form", url: input.url }, footer: [footer] });
  return { subject, text, html };
}

/** Sent once, FINAL_NOTICE_DAYS before the purge, for a deleted form that a website used in its last week. */
export function deletedFormFinalNoticeEmail(input: {
  appName: string;
  formName: string;
  deletedAt: number;
  purgeAt: number;
  lastHitAt: number;
  from: string | null;
  url: string;
}): RenderedEmail {
  const subject = `"${input.formName}" will be deleted for good on ${shortDate(input.purgeAt)}`;
  const intro =
    `You deleted the form "${input.formName}" on ${shortDate(input.deletedAt)}. A website sent it a message on ` +
    `${shortDate(input.lastHitAt)}${fromText(input.from)}, so a page may still depend on it.`;
  const when =
    `On ${shortDate(input.purgeAt)} we remove the form and its stored submissions for good. After that, its access key can't be restored ` +
    "and the website will need a new form's key.";
  const what = "To keep the form and its key, restore it before then.";
  const footer = "We send this once, a few days before a deleted form is removed, and only when a website still used it in its last week.";
  const text = [intro, "", when, "", what, "", `Restore it: ${input.url}`, "", footer].join("\n");
  const html = htmlEmail({ appName: input.appName, paragraphs: [intro, when, what], cta: { label: "Restore the form", url: input.url }, footer: [footer] });
  return { subject, text, html };
}

/** The daily check of watched keys (src/server/watch.ts): one email listing every watched form that can't take messages. */
export function watchedFormsEmail(input: { appName: string; problems: { label: string; problem: string }[]; url: string }): RenderedEmail {
  const n = input.problems.length;
  const subject = n === 1 ? "Daily check: a watched form can't take messages" : `Daily check: ${n} watched forms can't take messages`;
  const intro = n === 1 ? "Today's check of your watched forms found a problem:" : `Today's check of your watched forms found ${n} problems:`;
  const lines = input.problems.map((p) => `${p.label}: ${p.problem}`);
  const footer = "You get this because the keys are listed in WFF_WATCH_FORM_KEYS or used by the contact page. The check runs once a day.";
  const text = [intro, "", ...lines.map((l) => `- ${l}`), "", `Your forms: ${input.url}`, "", footer].join("\n");
  const html = htmlEmail({ appName: input.appName, paragraphs: [intro, ...lines], cta: { label: "Open your forms", url: input.url }, footer: [footer] });
  return { subject, text, html };
}
