/**
 * Custom HTML notification template (W1-D): a small allowlist sanitiser and the token filler.
 *
 * Pure code with no Workers globals (its one import, ./labels, is pure too): the dashboard imports it, so the live preview
 * shows exactly what the email will contain.
 *
 * Security model:
 * - The owner's HTML is sanitised when it is saved AND again every time an email is rendered (after the tokens
 *   are filled), so the render-time pass is the one that counts. Only allowlisted tags and attributes survive;
 *   everything is re-serialised by us (attribute values are always quoted and escaped).
 * - Dropped with their content: script, style, iframe, object, form, head, title, svg, math, template and other
 *   active or raw-text elements. Dropped (content kept as text): any tag not on the allowlist, including embed,
 *   link, meta and base. Comments, doctypes and processing instructions are dropped.
 * - Attributes: event handlers and anything else off the allowlist are dropped. Links may only be https: or
 *   mailto:, images only https:. Inline styles lose declarations that can load or run anything (url(), expression,
 *   @import, escapes) and `position`, so nothing can cover the footer.
 * - Token values are HTML-escaped before the render-time pass, so a submitted value can never add markup; a value
 *   placed in href/src is still checked as a URL by that pass.
 * - Tags left open are closed at the end, so the footer we append can never sit inside the owner's markup.
 */

import { labelledFields } from "./labels";

const escHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const ALLOWED_TAGS = new Set([
  "a", "abbr", "b", "blockquote", "br", "caption", "center", "cite", "code", "col", "colgroup", "dd", "del", "div", "dl",
  "dt", "em", "font", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "ins", "kbd", "li", "mark", "ol", "p", "pre",
  "q", "s", "small", "span", "strike", "strong", "sub", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr",
  "tt", "u", "ul",
]);
const VOID_TAGS = new Set(["br", "hr", "img", "col"]);
/** Removed together with everything up to their closing tag. */
const DROP_WITH_CONTENT = new Set([
  "script", "style", "iframe", "object", "form", "head", "title", "svg", "math", "template", "noscript", "noembed",
  "noframes", "xmp", "textarea", "select", "applet", "audio", "video", "canvas", "frameset", "plaintext", "button",
]);

const GLOBAL_ATTRS = new Set(["style", "align", "valign", "width", "height", "bgcolor", "color", "border", "dir", "lang", "title", "class"]);
const TAG_ATTRS: Record<string, readonly string[]> = {
  a: ["href"],
  img: ["src", "alt"],
  font: ["face", "size"],
  table: ["cellpadding", "cellspacing", "role"],
  td: ["colspan", "rowspan", "nowrap"],
  th: ["colspan", "rowspan", "nowrap", "scope"],
  col: ["span"],
  colgroup: ["span"],
  ol: ["start", "type"],
  ul: ["type"],
  blockquote: ["cite"],
  q: ["cite"],
};
const URL_ATTRS = new Set(["href", "src", "cite"]);
const ATTR_VALUE_MAX = 2048;

/** Declarations that may not appear in an inline style (they can cover the footer or load resources). */
const DENIED_CSS_PROPS = new Set(["position", "behavior", "behaviour", "-moz-binding", "z-index", "content"]);
const DENIED_CSS_VALUE = /url\s*\(|expression\s*\(|image-set\s*\(|attr\s*\(|javascript:|vbscript:|data:|@import|\\|<|>|\/\*|\*\//i;

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", colon: ":", tab: "\t", newline: "\n" };

/** Decode character references in an attribute value (numeric always, a few common named ones). */
export function decodeEntities(s: string): string {
  return s.replace(/&(?:#(\d{1,8});?|#[xX]([0-9a-fA-F]{1,7});?|([a-zA-Z]{2,8});)/g, (m, dec?: string, hex?: string, name?: string) => {
    if (dec || hex) {
      const cp = dec ? Number(dec) : parseInt(hex!, 16);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "�";
      return String.fromCodePoint(cp);
    }
    const v = NAMED[name!.toLowerCase()];
    return v ?? m;
  });
}

/** A whole-value token ({{dashboard_link}} or {{field:x}}) that is filled in at send time. */
const TOKEN_URL_RE = /^\{\{\s*(?:dashboard_link|field:[^{}]{1,100})\s*\}\}/;

/** An allowed link or image URL: https (links: https or mailto). Tab/newline are what browsers strip, so reject them. */
export function safeUrl(raw: string, kind: "link" | "image", allowTokens = false): string | null {
  const v = raw.replace(/^[\u0000- ]+|[\u0000- ]+$/g, "");
  if (!v || /[\u0000-\u001f\u007f]/.test(v)) return null;
  if (allowTokens && TOKEN_URL_RE.test(v)) return v;
  if (/^https:\/\/[^\s/]/i.test(v)) return v;
  if (kind === "link" && /^mailto:[^\s]/i.test(v)) return v;
  return null;
}

/** Keep only harmless declarations of an inline style. Returns "" when nothing is left. */
export function sanitizeStyle(raw: string): string {
  const out: string[] = [];
  for (const decl of raw.split(";")) {
    const i = decl.indexOf(":");
    if (i < 1) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim();
    if (!/^-?[a-z][a-z-]{0,40}$/.test(prop) || DENIED_CSS_PROPS.has(prop)) continue;
    if (!value || value.length > 300 || DENIED_CSS_VALUE.test(value) || /[\u0000-\u001f\u007f]/.test(value)) continue;
    out.push(`${prop}:${value}`);
  }
  return out.join(";");
}

function cleanAttr(tag: string, name: string, rawValue: string, allowTokens: boolean): string | null {
  if (!GLOBAL_ATTRS.has(name) && !(TAG_ATTRS[tag] ?? []).includes(name)) return null;
  const value = decodeEntities(rawValue);
  if (value.length > ATTR_VALUE_MAX) return null;
  if (URL_ATTRS.has(name)) return safeUrl(value, tag === "img" ? "image" : "link", allowTokens);
  if (name === "style") return sanitizeStyle(value) || null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return null;
  return value;
}

/** Text between tags: keep well-formed character references, escape everything else that could start markup. */
const escapeText = (s: string) =>
  s.replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#\d{1,7}|#[xX][0-9a-fA-F]{1,6});)/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const isNameStart = (c: string | undefined) => !!c && /[a-zA-Z]/.test(c);
const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";

/** Index just past the closing tag `</name ...>` from `from`, or the end of the input when it never closes. */
function skipPastClose(html: string, name: string, from: number): number {
  if (name === "plaintext") return html.length;
  const re = new RegExp(`</${name}(?=[\\s/>]|$)[^>]*>?`, "gi");
  re.lastIndex = from;
  const m = re.exec(html);
  return m ? m.index + m[0].length : html.length;
}

export interface SanitizeOptions {
  /** Save time: let a {{dashboard_link}} or {{field:x}} token stand for a URL (checked again at render time). */
  allowTokenUrls?: boolean;
}

/** Sanitise owner HTML for an email body. Idempotent: sanitising the output again returns it unchanged. */
export function sanitizeEmailHtml(html: string, opts: SanitizeOptions = {}): string {
  const allowTokens = opts.allowTokenUrls === true;
  const n = html.length;
  const out: string[] = [];
  const open: string[] = [];
  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      out.push(escapeText(html.slice(i)));
      break;
    }
    if (lt > i) out.push(escapeText(html.slice(i, lt)));
    i = lt;
    const next = html[i + 1];
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (next === "!" || next === "?") {
      const end = html.indexOf(">", i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (next === "/") {
      const end = html.indexOf(">", i);
      if (!isNameStart(html[i + 2])) {
        // "</" not followed by a letter: a bogus comment up to ">" (or text when there is none).
        if (end < 0) {
          out.push("&lt;/");
          i += 2;
        } else i = end + 1;
        continue;
      }
      let j = i + 2;
      while (j < n && !isSpace(html[j]) && html[j] !== "/" && html[j] !== ">") j++;
      const name = html.slice(i + 2, j).toLowerCase();
      i = end < 0 ? n : end + 1;
      const at = open.lastIndexOf(name);
      if (at >= 0) while (open.length > at) out.push(`</${open.pop()}>`);
      continue;
    }
    if (!isNameStart(next)) {
      out.push("&lt;");
      i += 1;
      continue;
    }

    // Start tag: name, then attributes, per the HTML tokenizer (quotes, unquoted values, "/" between attributes).
    let j = i + 1;
    while (j < n && !isSpace(html[j]) && html[j] !== "/" && html[j] !== ">") j++;
    const tag = html.slice(i + 1, j).toLowerCase();
    const attrs: [string, string][] = [];
    let closed = false;
    while (j < n) {
      while (j < n && (isSpace(html[j]) || html[j] === "/")) j++;
      if (j >= n) break;
      if (html[j] === ">") {
        closed = true;
        j++;
        break;
      }
      const ns = j;
      j++; // the first character may be "=" (an attribute literally named "=...")
      while (j < n && !isSpace(html[j]) && html[j] !== "/" && html[j] !== ">" && html[j] !== "=") j++;
      const name = html.slice(ns, j).toLowerCase();
      while (j < n && isSpace(html[j])) j++;
      let value = "";
      if (html[j] === "=") {
        j++;
        while (j < n && isSpace(html[j])) j++;
        const q = html[j];
        if (q === '"' || q === "'") {
          const end = html.indexOf(q, j + 1);
          value = html.slice(j + 1, end < 0 ? n : end);
          j = end < 0 ? n : end + 1;
        } else {
          const vs = j;
          while (j < n && !isSpace(html[j]) && html[j] !== ">") j++;
          value = html.slice(vs, j);
        }
      }
      attrs.push([name, value]);
    }
    i = j;
    if (!closed) break; // a tag cut off by the end of the input is dropped (as browsers do)

    if (DROP_WITH_CONTENT.has(tag)) {
      i = skipPastClose(html, tag, i);
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) continue;

    const seen = new Set<string>();
    let s = `<${tag}`;
    for (const [name, value] of attrs) {
      if (seen.has(name)) continue; // first one wins, as in browsers
      seen.add(name);
      const clean = cleanAttr(tag, name, value, allowTokens);
      if (clean !== null) s += ` ${name}="${escHtml(clean)}"`;
    }
    out.push(`${s}>`);
    if (!VOID_TAGS.has(tag)) open.push(tag);
  }
  while (open.length) out.push(`</${open.pop()}>`);
  return out.join("");
}

// ------------------------------------------------------------------------------------------------ tokens

export interface CustomTemplateContext {
  formName: string;
  /** Already formatted, e.g. "Sat, 13 Dec 2026 09:30:00 GMT". */
  submittedAt: string;
  fields: Record<string, string>;
  /** Our own HTML for {{fields_table}} (inserted as markup, then sanitised with everything else). */
  fieldsTableHtml: string;
  /** Link to this submission in the dashboard, or null when no dashboard origin is configured. */
  dashboardLink: string | null;
}

const TOKEN_RE = /\{\{\s*(form_name|submitted_at|fields_table|dashboard_link|field:([^{}]{1,100}?))\s*\}\}/g;

function lookupField(fields: Record<string, string>, name: string): string {
  if (Object.hasOwn(fields, name)) return fields[name] ?? "";
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(fields)) if (k.toLowerCase() === want) return v;
  return "";
}

/** Replace the tokens. Every value except {{fields_table}} (ours) is HTML-escaped. Unknown tokens stay as they are. */
export function fillCustomTokens(html: string, ctx: CustomTemplateContext): string {
  return html.replace(TOKEN_RE, (_m, token: string, field?: string) => {
    if (field !== undefined) return escHtml(lookupField(ctx.fields, field.trim()));
    switch (token) {
      case "form_name":
        return escHtml(ctx.formName);
      case "submitted_at":
        return escHtml(ctx.submittedAt);
      case "fields_table":
        return ctx.fieldsTableHtml;
      case "dashboard_link":
        return ctx.dashboardLink ? escHtml(ctx.dashboardLink) : "";
      default:
        return "";
    }
  });
}

/** The email body from a stored template: fill tokens, then sanitise again (the pass that guards the send). */
export function renderCustomHtml(template: string, ctx: CustomTemplateContext): string {
  return sanitizeEmailHtml(fillCustomTokens(template, ctx));
}

/**
 * The default {{fields_table}}: readable labels and values side by side, every label and value escaped. Empty
 * values are left out unless `showEmpty` (W1-E, the form's "Show empty fields in emails" setting).
 */
export function fieldsTableHtml(fields: Record<string, string>, showEmpty = false): string {
  return (
    `<table style="border-collapse:collapse">` +
    labelledFields(fields, showEmpty)
      .map(
        ({ label: k, value: v }) =>
          `<tr><td style="padding:6px 12px 6px 0;color:#555;vertical-align:top"><strong>${escHtml(k)}</strong></td>` +
          `<td style="padding:6px 0;white-space:pre-wrap;overflow-wrap:anywhere">${escHtml(v)}</td></tr>`,
      )
      .join("") +
    `</table>`
  );
}

/** UTF-8 size of a template, for the 20 KB limit. */
export const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;
