/** Hand-written types of the Notra Sites content API (`/_notra/api/v1` on a site). */

export type SiteContentArea = "blog" | "changelog";

export interface SiteContentAuthor {
  /** The author's id in blog.json, or null for an inline byline without one. */
  id: string | null;
  name: string;
  title: string | null;
  bio: string | null;
  /** Absolute URL of the avatar. */
  avatarUrl: string | null;
  url: string | null;
  links: string[];
}

export interface SiteContentTag {
  name: string;
  slug: string;
}

export interface SiteContentImage {
  /** Absolute URL. */
  url: string;
  alt: string | null;
}

export interface SiteContentEntrySummary {
  area: SiteContentArea;
  /** Language tag of this version, like `en` or `pt-BR`. */
  locale: string;
  /** The file path below blog/ or changelog/ without the extension. May contain `/`. */
  slug: string;
  /** Canonical URL: on the frontend address when one is set, else on the hosted site. */
  url: string;
  title: string;
  description: string | null;
  excerpt: string | null;
  publishedAt: string;
  updatedAt: string | null;
  /** Changelog version, when set. */
  version: string | null;
  authors: SiteContentAuthor[];
  tags: SiteContentTag[];
  image: SiteContentImage | null;
  featured: boolean;
  hidden: boolean;
  noindex: boolean;
  readingTimeMinutes: number;
}

export interface SiteContentEntry extends SiteContentEntrySummary {
  /** The rendered body, with absolute asset URLs and no scripts or styles. */
  html: string;
  markdown: string;
  headings: Array<{ depth: number; id: string; text: string }>;
  alternates: Array<{ locale: string; url: string }>;
  seo: {
    title: string;
    description: string | null;
    canonicalUrl: string;
    robots: string;
    image: SiteContentImage | null;
    openGraphType: string;
    jsonLd: Array<Record<string, unknown>>;
  };
}

export interface SiteContentPagination {
  limit: number;
  currentPage: number;
  nextPage: number | null;
  previousPage: number | null;
  totalPages: number;
  totalItems: number;
}

export interface SiteContentSection {
  area: SiteContentArea;
  locale: string;
  default: boolean;
  title: string;
  description: string | null;
  url: string;
  feedUrl: string;
  sitemapUrl: string;
  totalEntries: number;
}

export interface SiteContentSite {
  name: string;
  description: string | null;
  language: string;
  locales: string[];
  canonicalOrigin: string;
  /** The live production deployment; changes on every publish. */
  deploymentId: string;
  sections: SiteContentSection[];
}

export interface SiteContentSitemapUrl {
  url: string;
  area: SiteContentArea;
  locale: string;
  slug: string;
  lastModified: string;
}

export type SiteContentErrorCode =
  | "missing_key"
  | "invalid_key"
  | "headless_disabled"
  | "payment_required"
  | "not_found"
  | "invalid_request"
  | "method_not_allowed"
  | "rate_limited"
  | "content_not_built"
  | "unavailable"
  | "site_unavailable"
  | "comments_disabled"
  | "likes_disabled"
  | "forbidden_origin";

export interface SiteContentOptions {
  /** The site's address, like `https://acme.notra.site` or a connected domain. */
  site: string;
  /** A publishable `npk_` key from the site's Headless settings, like `process.env.NOTRA_CONTENT_KEY`. */
  key: string | undefined;
  /** A custom `fetch`, for example Next.js's with `next: { revalidate }` in `init`. */
  fetch?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
  /** Extra `fetch` options for every request, such as Next.js's `{ next: { revalidate: 60, tags: ["notra"] } }`. */
  init?: (RequestInit & { next?: { revalidate?: number | false; tags?: string[] } }) | undefined;
  /**
   * Revalidate with ETags: keeps the last response of up to 100 URLs in memory
   * and sends `If-None-Match`, so unchanged content comes back as a `304`
   * without a body. Leave it off when your framework's `fetch` already caches
   * responses, like Next.js with `next: { revalidate }`.
   */
  etags?: boolean | undefined;
}

export interface SiteContentListOptions {
  page?: number | undefined;
  /** 1 to 100. Defaults to 20. */
  limit?: number | undefined;
  /** A tag's slug. */
  tag?: string | undefined;
  /** An author id from blog.json. */
  author?: string | undefined;
  featured?: boolean | undefined;
  locale?: string | undefined;
}

export interface SiteContentLocaleOptions {
  locale?: string | undefined;
}

export interface SiteAgentProxyOptions {
  /** The site's Notra address, like `https://acme.notra.site` or a connected domain. */
  site: string;
  /** Your frontend's address, like `https://www.acme.com`, when the request URL your server sees is an internal one. */
  frontend?: string;
  /** The paths your frontend renders the sections under. Defaults to `/blog` and `/changelog`. */
  sections?: string[];
  /** Gives up on Notra after this many milliseconds and lets your frontend answer. Defaults to 10 seconds. */
  timeoutMs?: number;
  /** A custom fetch, for tests or a runtime without a global one. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Called when Notra can't be reached; the request then falls through to your frontend. */
  onError?: (error: unknown) => void;
}

export interface SiteContentChange {
  area: SiteContentArea;
  locale: string;
  slug: string;
  /** Where the entry is now, or where it was for a removed one. */
  url: string;
  change: "added" | "updated" | "removed";
}

/** Sent when a production deployment that changed published content goes live. */
export interface SiteContentPublishedEvent {
  id: string;
  type: "site.content.published";
  apiVersion: string;
  createdAt: string;
  organizationId: string;
  data: {
    siteId: string;
    /** Matches `X-Notra-Deployment` on content API responses. */
    deploymentId: string;
    previousDeploymentId: string | null;
    canonicalOrigin: string;
    /** Up to 200 changes; each translation is its own. */
    changes: SiteContentChange[];
    /** `true` when `changes` is incomplete: refresh everything. */
    truncated: boolean;
  };
}

/** A verified Notra webhook. Narrow on `type`; events other than `site.content.published` keep their own `data`. */
export type NotraWebhookEvent =
  | SiteContentPublishedEvent
  | { id: string; type: Exclude<string, "site.content.published">; apiVersion: string; createdAt: string; organizationId: string; data: Record<string, unknown> };
