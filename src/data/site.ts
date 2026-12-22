/** Site-wide constants for the marketing pages. */

export const SITE = {
  name: "WebfreeForm",
  url: "https://webfreeform.com",
  /** The home page URL with its trailing slash, as the canonical tag and structured data use it. */
  home: "https://webfreeform.com/",
  /** Public submit endpoint used in every snippet. */
  endpoint: "https://api.webfreeform.com/submit",
  /**
   * The source repository. It is private for now, so every GitHub link, "Edit on GitHub" link and the structured
   * data sameAs/codeRepository render only when `githubPublic` is true. Flip it once the repo is public.
   */
  githubPublic: true as boolean,
  github: "https://github.com/webfreeform/webfreeform",
  /** Social preview image (1200x630 PNG; social sites don't render SVG previews). */
  ogImage: "/og.png",
  ogImageAlt: "WebfreeForm: open-source form backend for static sites",
  /** Organisation logo for structured data (512px PNG). */
  logo: "/icon-512.png",
  /** Current release status, shown in the footer and the changelog. */
  status: "v1.3",
  /** Licence of the code, as the site states it. */
  license: "AGPL-3.0",
  licenseUrl: "https://www.gnu.org/licenses/agpl-3.0.html",
  /** Who builds and runs WebfreeForm (About page, footer, structured data founder, README). */
  maker: {
    name: "Bipul Kumar",
    url: "https://bipul.online/",
    github: "https://github.com/boopul22",
    instagram: "https://instagram.com/bipul.skill",
    image: "https://bipul.online/profile.png",
  },
} as const;

/** The repository URL (plus an optional sub-path such as "/issues"), or undefined while the repo is private. */
export function githubUrl(path = ""): string | undefined {
  return SITE.githubPublic ? `${SITE.github}${path}` : undefined;
}

/**
 * The dashboard is a separate app (Vite + React). Dev: port 5173 on the same host the site was
 * opened on (works over the LAN IP on a phone). Production: https://app.webfreeform.com.
 */
export function appUrl(path: string, astroUrl: URL): string {
  return import.meta.env.DEV ? `http://${astroUrl.hostname}:5173${path}` : `https://app.webfreeform.com${path}`;
}

/** Data files may use "app:/path" for dashboard links; this turns them into real URLs. */
export function resolveHref(href: string, astroUrl: URL): string {
  return href.startsWith("app:") ? appUrl(href.slice(4), astroUrl) : href;
}

export const LOGIN_PATH = "/login";
export const SIGNUP_PATH = "/login?signup=1";
/** The primary sign-up call to action, everywhere (glossary: never "Get started"). */
export const SIGNUP_CTA = "Get a free access key";

export interface NavLink {
  label: string;
  href: string;
}

/** Header links, left to right (Seline-style: Pricing, Blog, About us, then the Resources menu). */
export const primaryNav: NavLink[] = [
  { label: "Pricing", href: "/pricing" },
  { label: "Blog", href: "/blog" },
  { label: "About us", href: "/about" },
];

/** The header's "Resources" menu: icon, title and a one-line description per row. */
export const resourcesNav: (NavLink & { note: string; icon: "book" | "layers" | "cloud" | "sparkle" })[] = [
  { label: "Docs", href: "/docs", note: "Guides to add a form, stop spam and more", icon: "book" },
  { label: "Features", href: "/features", note: "Everything a form gets, on every plan", icon: "layers" },
  { label: "Self-host", href: "/self-host", note: "Run it on your own Cloudflare account", icon: "cloud" },
  { label: "Changelog", href: "/changelog", note: "What shipped and when", icon: "sparkle" },
];

export const footerColumns: { title: string; links: NavLink[] }[] = [
  {
    title: "Product",
    links: [
      { label: "Features", href: "/features" },
      { label: "Pricing", href: "/pricing" },
      { label: "Live demo", href: "/demo" },
      { label: "Self-host", href: "/self-host" },
      { label: "Changelog", href: "/changelog" },
    ],
  },
  {
    title: "Resources",
    links: [
      { label: "Documentation", href: "/docs" },
      { label: "Blog", href: "/blog" },
      { label: "Quick start", href: "/docs/getting-started/quickstart" },
      { label: "Framework guides", href: "/docs#frameworks" },
      { label: "Emails going to spam", href: "/docs/help/emails-in-spam" },
      { label: "Deliverability", href: "/deliverability" },
      { label: "vs Web3Forms", href: "/compare/web3forms" },
      { label: "vs Formspree", href: "/compare/formspree" },
      { label: "vs Netlify Forms", href: "/compare/netlify-forms" },
      { label: "vs FormSubmit", href: "/compare/formsubmit" },
      { label: "All alternatives", href: "/alternatives" },
    ],
  },
  {
    title: "Company",
    links: [
      { label: "About", href: "/about" },
      { label: "Security", href: "/security" },
      { label: "Contact", href: "/contact" },
      { label: "Report abuse", href: "/report" },
      ...(SITE.githubPublic ? [{ label: "Source on GitHub", href: SITE.github }] : []),
    ],
  },
  {
    title: "Legal",
    links: [
      { label: "Terms", href: "/legal/terms" },
      { label: "Privacy", href: "/legal/privacy" },
      { label: "Acceptable use", href: "/legal/acceptable-use" },
      { label: "Cookies", href: "/legal/cookies" },
    ],
  },
];

/** The HTML snippet shown in the hero and in the docs teaser. */
export const htmlSnippet = `<form action="${SITE.endpoint}" method="POST">
  <input type="hidden" name="access_key" value="YOUR_ACCESS_KEY">
  <input type="text" name="name" required>
  <input type="email" name="email" required>
  <textarea name="message" required></textarea>
  <input type="checkbox" name="botcheck" style="display:none" tabindex="-1" autocomplete="off">
  <button type="submit">Send</button>
</form>`;
