import type { SiteContentEntry } from "./types.js";

/** An entry's SEO as page metadata, in the shape Next.js's `generateMetadata` returns. */
export function entryMetadata(entry: SiteContentEntry) {
  const image = entry.seo.image ?? entry.image;
  const images = image ? [{ url: image.url, ...(image.alt ? { alt: image.alt } : {}) }] : [];
  return {
    title: { absolute: entry.seo.title },
    description: entry.seo.description,
    robots: entry.seo.robots,
    alternates: {
      canonical: entry.seo.canonicalUrl,
      languages: Object.fromEntries([[entry.locale, entry.url], ...entry.alternates.map(({ locale, url }) => [locale, url])]) as Record<string, string>,
    },
    openGraph: {
      type: entry.seo.openGraphType === "article" ? ("article" as const) : ("website" as const),
      url: entry.seo.canonicalUrl,
      title: entry.seo.title,
      ...(entry.seo.description ? { description: entry.seo.description } : {}),
      publishedTime: entry.publishedAt,
      ...(entry.updatedAt ? { modifiedTime: entry.updatedAt } : {}),
      images,
    },
    twitter: { card: image ? ("summary_large_image" as const) : ("summary" as const) },
  };
}

/** An entry's schema.org data, safe to put inside `<script type="application/ld+json">`. */
export function entryJsonLd(entry: SiteContentEntry): string {
  return JSON.stringify(entry.seo.jsonLd).replaceAll("<", "\\u003c");
}
