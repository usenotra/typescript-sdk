import { NotraContentError } from "./errors.js";
import type {
  SiteContentArea,
  SiteContentAuthor,
  SiteContentEntry,
  SiteContentEntrySummary,
  SiteContentListOptions,
  SiteContentLocaleOptions,
  SiteContentOptions,
  SiteContentPagination,
  SiteContentSite,
  SiteContentSitemapUrl,
  SiteContentTag,
} from "./types.js";

const VERSION_PATH = "/_notra/api/v1";
const ETAG_CACHE_LIMIT = 100;
const LOCALE_SEGMENT = /^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/i;

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function matches(body: unknown, envelope: Record<string, "array" | "object">): boolean {
  if (typeof body !== "object" || body === null) {
    return false;
  }
  return Object.entries(envelope).every(([name, kind]) => {
    const value: unknown = Reflect.get(body, name);
    return kind === "array" ? Array.isArray(value) : typeof value === "object" && value !== null && !Array.isArray(value);
  });
}

/**
 * Reads a headless Notra Site's published content with a publishable key.
 * Safe in the browser: the key only reads what's already public.
 */
export class NotraSiteContent {
  readonly #base: string;
  readonly #key: string;
  readonly #fetch: (input: string, init?: RequestInit) => Promise<Response>;
  readonly #init: RequestInit | undefined;
  readonly #etags: Map<string, { etag: string; text: string }> | null;

  constructor(options: SiteContentOptions) {
    const site = new URL(options.site);
    if (site.protocol !== "https:" && site.protocol !== "http:") {
      throw new TypeError("site must be an http(s) address");
    }
    if (!options.key) {
      throw new TypeError("key is missing: pass the site's publishable npk_ key, for example from process.env.NOTRA_CONTENT_KEY");
    }
    if (!options.key.startsWith("npk_")) {
      throw new TypeError("key must be a publishable npk_ key from the site's Headless settings");
    }
    this.#base = `${site.origin}${VERSION_PATH}`;
    this.#key = options.key;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#init = options.init;
    this.#etags = options.etags ? new Map() : null;
  }

  /** The site's name, languages, sections and live deployment. */
  async site(): Promise<SiteContentSite> {
    return (await this.#get<{ site: SiteContentSite }>("/site", { site: "object" })).site;
  }

  /** Listed entries of a section in the hosted index's order: featured posts first, then newest first. */
  entries(
    area: SiteContentArea,
    options: SiteContentListOptions = {}
  ): Promise<{ entries: SiteContentEntrySummary[]; pagination: SiteContentPagination }> {
    return this.#get(`/${area}/entries`, { entries: "array", pagination: "object" }, {
      page: options.page,
      limit: options.limit,
      tag: options.tag,
      author: options.author,
      featured: options.featured,
      locale: options.locale,
    });
  }

  /** One entry with its HTML, Markdown and SEO, or `null` when there's none with that slug. */
  async entry(
    area: SiteContentArea,
    slug: string,
    options: SiteContentLocaleOptions = {}
  ): Promise<SiteContentEntry | null> {
    const segments = slug.split("/");
    // A slug comes from your route params: "", "." or ".." would read another route.
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      return null;
    }
    const path = segments.map(encodeURIComponent).join("/");
    try {
      return (await this.#get<{ entry: SiteContentEntry }>(`/${area}/entries/${path}`, { entry: "object" }, { locale: options.locale })).entry;
    } catch (error) {
      if (error instanceof NotraContentError && error.code === "not_found") {
        return null;
      }
      throw error;
    }
  }

  /**
   * The entry at a URL path below the section, as your catch-all route gets
   * it: `["2026", "launch"]` or `"2026/launch"`, and `["de", "2026", "launch"]`
   * for its German translation. `null` when there's no such entry.
   */
  async entryAt(area: SiteContentArea, path: string | readonly string[]): Promise<SiteContentEntry | null> {
    const segments = (typeof path === "string" ? path.split("/") : [...path]).map(decodeSegment);
    if (segments.length === 0 || segments.some((segment) => segment === null || segment.includes("/"))) {
      return null;
    }
    const [first, ...rest] = segments as string[];
    // Only a segment shaped like a language (`de`, `pt-BR`) can be a translation, so `2026/launch` needs no `/site`.
    if (rest.length > 0 && first !== undefined && LOCALE_SEGMENT.test(first)) {
      const { sections } = await this.site();
      const translation = sections.find(
        (section) => section.area === area && !section.default && section.locale.toLowerCase() === first?.toLowerCase()
      );
      if (translation) {
        return this.entry(area, rest.join("/"), { locale: translation.locale });
      }
    }
    return this.entry(area, segments.join("/"));
  }

  /** Tags of a section with how many entries use each. */
  async tags(area: SiteContentArea, options: SiteContentLocaleOptions = {}): Promise<Array<SiteContentTag & { count: number }>> {
    return (await this.#get<{ tags: Array<SiteContentTag & { count: number }> }>(`/${area}/tags`, { tags: "array" }, { locale: options.locale })).tags;
  }

  /** Authors with how many entries each wrote. */
  async authors(options: SiteContentLocaleOptions = {}): Promise<Array<SiteContentAuthor & { count: number }>> {
    return (await this.#get<{ authors: Array<SiteContentAuthor & { count: number }> }>("/authors", { authors: "array" }, { locale: options.locale })).authors;
  }

  /** Every listed entry's canonical URL, for your own sitemap. */
  async sitemap(): Promise<SiteContentSitemapUrl[]> {
    return (await this.#get<{ urls: SiteContentSitemapUrl[] }>("/sitemap", { urls: "array" })).urls;
  }

  /** Every listed entry of a section, following the pages. */
  async *allEntries(
    area: SiteContentArea,
    options: Omit<SiteContentListOptions, "page" | "limit"> = {}
  ): AsyncGenerator<SiteContentEntrySummary> {
    for (let page: number | null = 1; page !== null; ) {
      const result = await this.entries(area, { ...options, page, limit: 100 });
      yield* result.entries;
      const next = result.pagination.nextPage;
      page = typeof next === "number" && next > page ? next : null;
    }
  }

  async #get<T>(
    path: string,
    envelope: Record<string, "array" | "object">,
    query: Record<string, string | number | boolean | undefined> = {}
  ): Promise<T> {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) {
        params.set(name, String(value));
      }
    }
    const search = params.size > 0 ? `?${params}` : "";
    const url = `${this.#base}${path}${search}`;
    const kept = this.#etags?.get(url);
    const headers = new Headers(this.#init?.headers);
    headers.set("Authorization", `Bearer ${this.#key}`);
    headers.set("Accept", "application/json");
    if (kept) {
      headers.set("If-None-Match", kept.etag);
    }
    const response = await this.#fetch(url, {
      ...this.#init,
      method: "GET",
      headers: Object.fromEntries(headers),
    });
    // Only JSON objects are kept, so the stored text always parses.
    if (kept && response.status === 304) {
      this.#keep(url, kept);
      return JSON.parse(kept.text) as T;
    }
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Not the API's JSON, for example a proxy's error page.
    }
    // A 2xx that isn't this route's JSON, like a frontend's HTML or JSON fallback, is an error too.
    if (!(response.ok && matches(body, envelope))) {
      throw new NotraContentError(response.status, body, response.headers);
    }
    const etag = response.headers.get("etag");
    if (this.#etags && etag) {
      this.#keep(url, { etag, text });
    }
    return body as T;
  }

  #keep(url: string, kept: { etag: string; text: string }) {
    const etags = this.#etags;
    if (!etags) {
      return;
    }
    etags.delete(url);
    etags.set(url, kept);
    if (etags.size > ETAG_CACHE_LIMIT) {
      const oldest = etags.keys().next().value;
      if (oldest !== undefined) {
        etags.delete(oldest);
      }
    }
  }
}
