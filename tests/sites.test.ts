import { expect, test } from "bun:test";

import { NotraContentError, NotraSiteContent } from "../src/sites.js";

const KEY = "npk_TestKeyForTheSdkSuiteOnly00001";

function content(replies: Response[], init: RequestInit = { headers: { "x-extra": "1" } }) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const sites = new NotraSiteContent({
    site: "https://acme.notra.site/blog",
    key: KEY,
    init,
    fetch: async (input, init = {}) => {
      calls.push({ url: new URL(input), init });
      const reply = replies.shift();
      if (!reply) {
        throw new Error("No reply left");
      }
      return reply;
    },
  });
  return { sites, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const pagination = (currentPage: number, nextPage: number | null) => ({
  limit: 100,
  currentPage,
  nextPage,
  previousPage: currentPage > 1 ? currentPage - 1 : null,
  totalPages: 2,
  totalItems: 3,
});

test("sends the key as a Bearer token to the site's own origin", async () => {
  const { sites, calls } = content([json({ entries: [], pagination: pagination(1, null) })]);
  await sites.entries("blog", { tag: "product", limit: 5, featured: true, locale: undefined });
  const [call] = calls;
  expect(call?.url.href).toBe("https://acme.notra.site/_notra/api/v1/blog/entries?limit=5&tag=product&featured=true");
  const headers = new Headers(call?.init.headers);
  expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
  expect(headers.get("x-extra")).toBe("1");
  expect(call?.init.method).toBe("GET");
});

test("keeps the slashes of nested slugs and returns null for a missing entry", async () => {
  const { sites, calls } = content([
    json({ entry: { slug: "2026/launch", title: "Launch" } }),
    json({ error: { code: "not_found", message: "No blog entry" } }, 404),
  ]);
  expect((await sites.entry("blog", "2026/launch", { locale: "de" }))?.title).toBe("Launch");
  expect(calls[0]?.url.pathname).toBe("/_notra/api/v1/blog/entries/2026/launch");
  expect(calls[0]?.url.search).toBe("?locale=de");
  expect(await sites.entry("blog", "missing")).toBeNull();
});

test("throws the API's error code and Retry-After", async () => {
  const { sites } = content([
    json({ error: { code: "rate_limited", message: "Too many requests." } }, 429, { "retry-after": "60" }),
    new Response("<html>Bad gateway</html>", { status: 502 }),
  ]);
  const limited = await sites.site().catch((error: unknown) => error);
  expect(limited).toBeInstanceOf(NotraContentError);
  expect((limited as NotraContentError).code).toBe("rate_limited");
  expect((limited as NotraContentError).retryAfter).toBe(60);
  const proxy = await sites.site().catch((error: unknown) => error);
  expect((proxy as NotraContentError).status).toBe(502);
  expect((proxy as NotraContentError).code).toBeUndefined();
});

test("reads Retry-After as a date and keeps unknown error codes", async () => {
  const later = new Date(Date.now() + 30_000).toUTCString();
  const { sites } = content([json({ error: { code: "new_code", message: "Later." } }, 503, { "retry-after": later })]);
  const error = (await sites.site().catch((caught: unknown) => caught)) as NotraContentError;
  expect(error.code).toBe("new_code");
  expect(error.retryAfter).toBeGreaterThan(25);
  expect(error.retryAfter).toBeLessThanOrEqual(31);
});

test("init headers can't add a second Authorization or Accept", async () => {
  const { sites, calls } = content([json({ urls: [] })], {
    headers: { authorization: "Bearer npk_old", accept: "text/html", "x-extra": "1" },
  });
  await sites.sitemap();
  const headers = new Headers(calls[0]?.init.headers);
  expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
  expect(headers.get("accept")).toBe("application/json");
  expect(headers.get("x-extra")).toBe("1");
});

test("rejects dot segments in a slug and a 2xx that isn't JSON", async () => {
  const { sites, calls } = content([new Response("<html>fallback</html>", { status: 200 })]);
  expect(await sites.entry("blog", "../site")).toBeNull();
  expect(await sites.entry("blog", "2026/./launch")).toBeNull();
  expect(calls).toHaveLength(0);
  const error = await sites.site().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(NotraContentError);
  expect((error as NotraContentError).status).toBe(200);
});

test("allEntries follows the pages", async () => {
  const { sites, calls } = content([
    json({ entries: [{ slug: "a" }, { slug: "b" }], pagination: pagination(1, 2) }),
    json({ entries: [{ slug: "c" }], pagination: pagination(2, null) }),
  ]);
  const slugs: string[] = [];
  for await (const entry of sites.allEntries("changelog")) {
    slugs.push(entry.slug);
  }
  expect(slugs).toEqual(["a", "b", "c"]);
  expect(calls.map((call) => call.url.searchParams.get("page"))).toEqual(["1", "2"]);
});

test("refuses a secret API key or a non-http site", () => {
  expect(() => new NotraSiteContent({ site: "https://acme.notra.site", key: "ntr_secret" })).toThrow(TypeError);
  expect(() => new NotraSiteContent({ site: "ftp://acme.notra.site", key: KEY })).toThrow(TypeError);
});

test("names a missing key instead of crashing on it", () => {
  const key = undefined as unknown as string;
  expect(() => new NotraSiteContent({ site: "https://acme.notra.site", key })).toThrow("key is missing");
  expect(() => new NotraSiteContent({ site: "https://acme.notra.site", key: "" })).toThrow("key is missing");
});

test("a Free workspace's 402 is a typed payment_required error", async () => {
  const { sites } = content([
    json({ error: { code: "payment_required", message: "Headless sites are part of Notra's paid plans." } }, 402),
  ]);
  const error = await sites.site().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(NotraContentError);
  const code: NotraContentError["code"] = (error as NotraContentError).code;
  expect(code === "payment_required").toBe(true);
  expect((error as NotraContentError).status).toBe(402);
});

test("with etags on, an unchanged response is revalidated and comes back as a 304", async () => {
  const calls: Array<string | null> = [];
  const replies = [
    json({ entries: [{ slug: "a" }], pagination: pagination(1, null) }, 200, { etag: '"v1"' }),
    new Response(null, { status: 304, headers: { etag: '"v1"' } }),
    json({ entries: [{ slug: "b" }], pagination: pagination(1, null) }, 200, { etag: '"v2"' }),
    json({ error: { code: "rate_limited", message: "Too many requests." } }, 429, { "retry-after": "60" }),
  ];
  const sites = new NotraSiteContent({
    site: "https://acme.notra.site",
    key: KEY,
    etags: true,
    fetch: async (_input, init = {}) => {
      calls.push(new Headers(init.headers).get("if-none-match"));
      const reply = replies.shift();
      if (!reply) {
        throw new Error("No reply left");
      }
      return reply;
    },
  });
  const first = await sites.entries("blog");
  expect(first.entries[0]?.slug).toBe("a");
  first.entries.length = 0;
  expect((await sites.entries("blog")).entries[0]?.slug).toBe("a");
  expect((await sites.entries("blog")).entries[0]?.slug).toBe("b");
  const limited = await sites.entries("blog").catch((error: unknown) => error);
  expect((limited as NotraContentError).code).toBe("rate_limited");
  expect(calls).toEqual([null, '"v1"', '"v1"', '"v2"']);
});

test("without etags, no request is conditional", async () => {
  const { sites, calls } = content([
    json({ site: { name: "Acme" } }, 200, { etag: '"v1"' }),
    json({ site: { name: "Acme" } }, 200, { etag: '"v1"' }),
  ]);
  await sites.site();
  await sites.site();
  expect(calls.map((call) => new Headers(call.init.headers).get("if-none-match"))).toEqual([null, null]);
});

test("a slug can't step out of its section", async () => {
  const { sites, calls } = content([]);
  for (const slug of ["", "../tags", "a/../../site", "./x", "a//b"]) {
    expect(await sites.entry("blog", slug)).toBeNull();
  }
  expect(calls).toHaveLength(0);
});

test("a 200 that isn't the API's JSON is an error, not an empty result", async () => {
  const { sites } = content([new Response("<!doctype html><p>app</p>", { status: 200, headers: { "content-type": "text/html" } })]);
  const error = await sites.site().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(NotraContentError);
  expect((error as NotraContentError).status).toBe(200);
  expect((error as NotraContentError).code).toBeUndefined();
});

test("a JSON fallback without a site is not an API response", async () => {
  const { sites } = content([json({ status: "ok" })]);
  await expect(sites.site()).rejects.toBeInstanceOf(NotraContentError);
});

test("every route checks its own response shape", async () => {
  const { sites } = content([
    json({ entries: {}, pagination: {} }),
    json({ entry: [] }),
    json({ tags: null }),
    json({ authors: "jan" }),
    json({ site: {} }),
  ]);
  await expect(sites.entries("blog")).rejects.toBeInstanceOf(NotraContentError);
  await expect(sites.entry("blog", "launch")).rejects.toBeInstanceOf(NotraContentError);
  await expect(sites.tags("blog")).rejects.toBeInstanceOf(NotraContentError);
  await expect(sites.authors()).rejects.toBeInstanceOf(NotraContentError);
  await expect(sites.sitemap()).rejects.toBeInstanceOf(NotraContentError);
});

test("headers passed in init never duplicate the key or Accept", async () => {
  const calls: Headers[] = [];
  const sites = new NotraSiteContent({
    site: "https://acme.notra.site",
    key: KEY,
    init: { headers: { authorization: "Bearer other", accept: "text/html" } },
    fetch: async (_input, init = {}) => {
      calls.push(new Headers(init.headers));
      return json({ site: { name: "Acme" } });
    },
  });
  await sites.site();
  expect(calls[0]?.get("authorization")).toBe(`Bearer ${KEY}`);
  expect(calls[0]?.get("accept")).toBe("application/json");
});

test("allEntries stops when a page doesn't move forward", async () => {
  const { sites, calls } = content([
    json({ entries: [{ slug: "a" }], pagination: pagination(1, 1) }),
  ]);
  const slugs: string[] = [];
  for await (const entry of sites.allEntries("blog")) {
    slugs.push(entry.slug);
  }
  expect(slugs).toEqual(["a"]);
  expect(calls).toHaveLength(1);
});
