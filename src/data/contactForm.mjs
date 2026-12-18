// @ts-check
/**
 * The access key behind webfreeform.com/contact. Public by design: it is in the page's HTML.
 *
 * One place for it, read by the contact page (src/pages/contact.astro), the daily check of watched keys
 * (src/server/watch.ts) and the pre-deploy check (tools/check-site-keys.mjs). A self-hosted site sets
 * WFF_CONTACT_ACCESS_KEY instead: the built-in key below only applies when the site host is webfreeform.com,
 * so other installs never post their visitors' messages to a form that doesn't exist on their server.
 */
export const OWN_SITE_HOST = "webfreeform.com";
export const OWN_CONTACT_KEY = "d2140f5c-b7cc-4a99-ad41-a1266b6a20fb"; // gitleaks:allow (public by design, see above)

/**
 * @param {{ contactKey?: string | null, siteHost?: string | null }} o
 * @returns {string | null} the key in lower case, or null when this site has no contact form key
 */
export function contactAccessKey(o) {
  const set = (o.contactKey ?? "").trim().toLowerCase();
  if (set) return set;
  return (o.siteHost || OWN_SITE_HOST) === OWN_SITE_HOST ? OWN_CONTACT_KEY : null;
}
