import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** The key press belongs to a field, a list or a menu, so single-key page shortcuts must leave it alone. */
export const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || !!t.closest("input,textarea,select,[role=combobox],[role=listbox],[role=menu],[role=option]"));

export const fmtNumber = (n: number) => new Intl.NumberFormat().format(n);

/** Time zone for dates in the SPA: the user's Profile choice, else the browser's (set in App.tsx, WP6). */
let displayTimeZone: string | undefined;
export function setDisplayTimeZone(tz: string | null | undefined) {
  displayTimeZone = tz || undefined;
}

export function fmtDate(ms: number | null | undefined, withTime = true) {
  if (!ms) return "Never";
  const d = new Date(ms);
  return withTime
    ? d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: displayTimeZone })
    : d.toLocaleDateString(undefined, { dateStyle: "medium", timeZone: displayTimeZone });
}

export function fmtRelative(ms: number | null | undefined) {
  if (!ms) return "Never";
  const diff = Date.now() - ms;
  const min = Math.round(diff / 60_000);
  if (min < 1) return "Just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const days = Math.round(h / 24);
  if (days < 7) return days === 1 ? "Yesterday" : `${days} days ago`;
  return fmtDate(ms, false); // absolute after a week
}

/** Only http(s) values become links (T20). */
/** fmtRelative inside a sentence: "just now", "2 days ago", but a date keeps its capital ("13 Dec 2026"). */
export const fmtAgo = (ms: number | null | undefined) => fmtRelative(ms).replace(/^[A-Z][a-z]+/, (w) => w.toLowerCase());

export function safeHttpUrl(v: string): string | null {
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Only same-site relative paths may be used after sign-in. Browsers drop tabs and newlines and read "\\" as
 * "/" when they parse a URL, so "/\t/evil.example" would become "//evil.example": reject control characters
 * and backslashes outright, then make sure the parsed URL stays on this origin.
 */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || next.length > 500 || /[\u0000-\u001f\u007f\\]/.test(next)) return "/";
  try {
    const base = "https://app.invalid";
    const u = new URL(next, base);
    if (u.origin !== base) return "/";
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return "/";
  }
}

const plural = new Intl.PluralRules("en");
/** "1 form", "3 forms". */
export const count = (n: number, one: string, many = `${one}s`) => `${fmtNumber(n)} ${plural.select(n) === "one" ? one : many}`;

/** Same comparison as the server (formNameKey): Unicode forms, case and runs of spaces are ignored. */
export function formNameKey(name: string): string {
  return name.normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase();
}

/** The message to show when `name` is already used by another of the account's forms, or null. */
export function formNameClash(forms: { id: string; name: string }[] | undefined, name: string, exceptId?: string): string | null {
  const key = formNameKey(name);
  if (!key || !forms) return null;
  const hit = forms.find((f) => f.id !== exceptId && formNameKey(f.name) === key);
  return hit ? `You already have a form called "${hit.name}". Pick another name.` : null;
}
