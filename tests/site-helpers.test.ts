import { createHmac } from "node:crypto";

import { expect, test } from "bun:test";

import { entryJsonLd, entryMetadata, NotraSiteContent, verifyWebhook } from "../src/sites.js";
import type { SiteContentEntry } from "../src/sites.js";

const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const EVENT = {
  id: "whev_1",
  type: "site.content.published",
  apiVersion: "2026-10-06",
  createdAt: "2026-12-15T09:30:00.000Z",
  organizationId: "org_1",
  data: { siteId: "site_1", deploymentId: "dep_2", previousDeploymentId: "dep_1", canonicalOrigin: "https://www.acme.com", changes: [], truncated: false },
};

function signed(body: string, options: { secret?: string; timestamp?: number; eventId?: string } = {}) {
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const eventId = options.eventId ?? "whev_1";
  const key = Buffer.from((options.secret ?? SECRET).replace(/^whsec_/, ""), "base64");
  const signature = createHmac("sha256", key).update(`whev_1.dlv_1.${timestamp}.${body}`).digest("base64");
  return new Request("https://www.acme.com/api/notra", {
    method: "POST",
    body,
    headers: {
      "x-notra-event-id": eventId,
      "x-notra-delivery-id": "dlv_1",
      "x-notra-timestamp": timestamp,
      "x-notra-signature": `v1,${signature}`,
    },
  });
}

test("verifyWebhook narrows other Notra events by type", async () => {
  const other = { id: "whev_9", type: "post.published", apiVersion: "2026-10-06", createdAt: "2026-12-16T00:00:00Z", organizationId: "org_1", data: { postId: "p1" } };
  const event = await verifyWebhook(signed(JSON.stringify(other)), SECRET);
  if (event?.type === "site.content.published") {
    throw new Error("a post event narrowed to site.content.published");
  }
  expect(event?.data["postId"]).toBe("p1");
});

test("verifyWebhook returns the event Notra signed", async () => {
  const event = await verifyWebhook(signed(JSON.stringify(EVENT)), SECRET);
  expect(event?.type).toBe("site.content.published");
  if (event?.type === "site.content.published") {
    expect(event.data.deploymentId).toBe("dep_2");
  }
});

test("verifyWebhook refuses forged, replayed or unkeyed requests", async () => {
  const body = JSON.stringify(EVENT);
  const other = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;
  expect(await verifyWebhook(signed(body, { secret: other }), SECRET)).toBeNull();
  expect(await verifyWebhook(signed(body, { timestamp: Math.floor(Date.now() / 1000) - 301 }), SECRET)).toBeNull();
  expect(await verifyWebhook(signed(body, { eventId: "whev_2" }), SECRET)).toBeNull();
  expect(await verifyWebhook(signed(body), undefined)).toBeNull();
  expect(await verifyWebhook(signed(body), "whsec_")).toBeNull();
  const tampered = signed(body);
  const changed = new Request(tampered.url, { method: "POST", headers: tampered.headers, body: body.replace("dep_2", "dep_3") });
  expect(await verifyWebhook(changed, SECRET)).toBeNull();
  expect(await verifyWebhook(new Request("https://www.acme.com/api/notra", { method: "POST", body }), SECRET)).toBeNull();
});

const KEY = "npk_TestKeyForTheSdkSuiteOnly00001";

const SITE = {
  site: {
    name: "Acme",
    description: null,
    language: "en",
    locales: ["en", "pt-BR", "de-x-lab"],
    canonicalOrigin: "https://www.acme.com",
    deploymentId: "dep_1",
    sections: [
      { area: "blog", locale: "en", default: true },
      { area: "blog", locale: "pt-BR", default: false },
      { area: "blog", locale: "de-x-lab", default: false },
    ],
  },
};

function client() {
  const urls: string[] = [];
  const notra = new NotraSiteContent({
    site: "https://acme.notra.site",
    key: KEY,
    fetch: async (input) => {
      const url = new URL(input);
      urls.push(`${url.pathname}${url.search}`);
      const body = url.pathname.endsWith("/site") ? SITE : url.pathname.includes("missing") ? null : { entry: { slug: url.pathname } };
      return body
        ? Response.json(body)
        : Response.json({ error: { code: "not_found", message: "No entry" } }, { status: 404 });
    },
  });
  return { notra, urls };
}

test("entryAt reads a catch-all route's segments, translations included", async () => {
  const { notra, urls } = client();
  expect(await notra.entryAt("blog", ["2026", "launch"])).toMatchObject({ slug: "/_notra/api/v1/blog/entries/2026/launch" });
  expect(await notra.entryAt("blog", ["pt-br", "launch"])).not.toBeNull();
  expect(await notra.entryAt("blog", "missing")).toBeNull();
  expect(await notra.entryAt("blog", ["..", "site"])).toBeNull();
  expect(await notra.entryAt("blog", ["%E0%A4%A"])).toBeNull();
  expect(await notra.entryAt("blog", [])).toBeNull();
  expect(urls.filter((url) => url.includes("/entries/"))).toEqual([
    "/_notra/api/v1/blog/entries/2026/launch",
    "/_notra/api/v1/blog/entries/launch?locale=pt-BR",
    "/_notra/api/v1/blog/entries/missing",
  ]);
  // Only `pt-br` looked like a language, so only that lookup read the site.
  expect(urls.filter((url) => url.endsWith("/site"))).toHaveLength(1);
});

test("entryAt routes a translation whose locale has a one-character subtag", async () => {
  const { notra, urls } = client();
  expect(await notra.entryAt("blog", ["de-x-lab", "launch"])).toMatchObject({
    slug: "/_notra/api/v1/blog/entries/launch",
  });
  expect(await notra.entryAt("blog", "de-x-lab/2026/launch")).toMatchObject({
    slug: "/_notra/api/v1/blog/entries/2026/launch",
  });
  expect(urls.filter((url) => url.includes("/entries/"))).toEqual([
    "/_notra/api/v1/blog/entries/launch?locale=de-x-lab",
    "/_notra/api/v1/blog/entries/2026/launch?locale=de-x-lab",
  ]);
});

test("entryAt rejects an embedded slash in any decoded path segment", async () => {
  const { notra, urls } = client();
  expect(await notra.entryAt("blog", "2026%2Flaunch")).toBeNull();
  expect(await notra.entryAt("blog", ["2026%2Flaunch"])).toBeNull();
  expect(await notra.entryAt("blog", ["2026/launch"])).toBeNull();
  expect(await notra.entryAt("blog", ["2026", "launch%2Fextra"])).toBeNull();
  expect(await notra.entryAt("blog", ["de-x-lab/2026", "launch"])).toBeNull();
  expect(urls).toEqual([]);
});

test("entryAt keeps valid nested segments and malformed paths null", async () => {
  const { notra, urls } = client();
  expect(await notra.entryAt("blog", "2026/launch")).toMatchObject({ slug: "/_notra/api/v1/blog/entries/2026/launch" });
  expect(await notra.entryAt("blog", ["2026", "", "launch"])).toBeNull();
  expect(await notra.entryAt("blog", ["2026%", "launch"])).toBeNull();
  expect(urls).toEqual(["/_notra/api/v1/blog/entries/2026/launch"]);
});

test("a key from an unset environment variable says what's missing", () => {
  expect(() => new NotraSiteContent({ site: "https://acme.notra.site", key: process.env["NOTRA_UNSET_FOR_TEST"] })).toThrow("key is missing");
});

const ENTRY = {
  locale: "en",
  url: "https://www.acme.com/blog/launch",
  publishedAt: "2026-10-01T00:00:00.000Z",
  updatedAt: null,
  image: { url: "https://acme.notra.site/blog/cover.png", alt: null },
  alternates: [{ locale: "de", url: "https://www.acme.com/blog/de/launch" }],
  seo: {
    title: "Launch - Acme",
    description: "We launched",
    canonicalUrl: "https://www.acme.com/blog/launch",
    robots: "index, follow",
    image: null,
    openGraphType: "article",
    jsonLd: [{ "@type": "BlogPosting", headline: "</script><script>alert(1)</script>" }],
  },
} as unknown as SiteContentEntry;

test("entryMetadata maps an entry's SEO onto page metadata", () => {
  expect(entryMetadata(ENTRY)).toEqual({
    title: { absolute: "Launch - Acme" },
    description: "We launched",
    robots: "index, follow",
    alternates: {
      canonical: "https://www.acme.com/blog/launch",
      languages: { en: "https://www.acme.com/blog/launch", de: "https://www.acme.com/blog/de/launch" },
    },
    openGraph: {
      type: "article",
      url: "https://www.acme.com/blog/launch",
      title: "Launch - Acme",
      description: "We launched",
      publishedTime: "2026-10-01T00:00:00.000Z",
      images: [{ url: "https://acme.notra.site/blog/cover.png" }],
    },
    twitter: { card: "summary_large_image" },
  });
});

test("entryJsonLd can't close its script element", () => {
  expect(entryJsonLd(ENTRY)).not.toContain("</script>");
  expect(JSON.parse(entryJsonLd(ENTRY))).toEqual(ENTRY.seo.jsonLd);
});
