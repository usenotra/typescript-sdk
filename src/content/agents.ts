import { classifyUserAgent } from "../tracking/classify.js";
import type { SiteAgentProxyOptions } from "./types.js";

const DEFAULT_SECTIONS = ["/blog", "/changelog"];
const DEFAULT_TIMEOUT_MS = 10_000;
const FORWARDED_HEADERS = ["accept", "user-agent", "referer", "x-forwarded-for", "x-vercel-ip-country"];
const CONDITIONAL_HEADERS = ["if-none-match", "if-modified-since"];
const DROPPED_RESPONSE_HEADERS = ["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"];
const QUERY_BODY_LIMIT = 16 * 1024;
const AGENT_FILES = ["llms.txt", "llms-full.txt", ".well-known/llms.txt", ".well-known/llms-full.txt", ".well-known/search"];

/**
 * Serves what AI agents get from a hosted Notra Site on your own frontend:
 * each section's `llms.txt`, `llms-full.txt` and agent search, every page as
 * Markdown at `<page>.md`, and the Markdown version of a page for agents that
 * ask for it with `Accept: text/markdown` or a known AI user agent. Call it
 * first in your middleware; it answers those requests from your Notra site
 * and returns `undefined` for everything else, which your frontend renders.
 */
export function createSiteAgentProxy(options: SiteAgentProxyOptions): (request: Request) => Promise<Response | undefined> {
  const site = new URL(options.site);
  if (site.protocol !== "https:" && site.protocol !== "http:") {
    throw new TypeError("site must be an http(s) address");
  }
  const sections = (options.sections ?? DEFAULT_SECTIONS).map((section) => `/${section.replace(/^\/+|\/+$/g, "")}`);
  const frontendHost = options.frontend ? new URL(options.frontend).host : null;
  const doFetch = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return async (request) => {
    if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "QUERY") {
      return undefined;
    }
    const url = new URL(request.url);
    const section = sections.find((mount) => mount === "/" || url.pathname === mount || url.pathname.startsWith(`${mount}/`));
    if (!section) {
      return undefined;
    }
    const file = isAgentFile(url.pathname, section);
    if (!file && (request.method === "QUERY" || !wantsMarkdown(request))) {
      return undefined;
    }
    const headers = new Headers();
    for (const name of [...FORWARDED_HEADERS, ...(file ? CONDITIONAL_HEADERS : [])]) {
      const value = request.headers.get(name);
      if (value !== null) {
        headers.set(name, value);
      }
    }
    // Notra skips its redirect to your frontend for requests your frontend forwards.
    // A visitor's own X-Forwarded-Host could make Notra redirect, so only `frontend` overrides the host.
    headers.set("x-forwarded-host", frontendHost ?? url.host);
    let body: string | undefined;
    if (request.method === "QUERY") {
      const read = await readLimited(request, QUERY_BODY_LIMIT);
      if (!read) {
        return new Response("Search query too large", { status: 413 });
      }
      body = new TextDecoder().decode(read);
      headers.set("content-type", request.headers.get("content-type") ?? "text/plain");
    }
    let upstream: Response;
    try {
      upstream = await doFetch(`${site.origin}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        ...(body === undefined ? {} : { body }),
      });
    } catch (error) {
      options.onError?.(error);
      return undefined;
    }
    // Only Notra's Markdown and text reach the agent, never one of its HTML pages, like a 404 with
    // the hosted theme's scripts, on your origin. Otherwise your frontend answers.
    if (!(file ? isAgentText(upstream) : upstream.status === 200 && isMarkdown(upstream))) {
      await upstream.body?.cancel();
      return undefined;
    }
    return passThrough(upstream, site.origin);
  };
}

async function readLimited(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const bytes = new Uint8Array(limit);
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (size + value.byteLength > limit) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, size);
    size += value.byteLength;
  }
  return bytes.slice(0, size);
}

function isAgentFile(pathname: string, section: string): boolean {
  if (pathname.endsWith(".md")) {
    return true;
  }
  const below = pathname.slice(section === "/" ? 1 : section.length + 1);
  return AGENT_FILES.some((file) => below === file || below.endsWith(`/${file}`));
}

function wantsMarkdown(request: Request): boolean {
  const accept = request.headers.get("accept") ?? "";
  if (/(^|,)\s*text\/(markdown|x-markdown)\b/i.test(accept)) {
    return true;
  }
  return classifyUserAgent(request.headers.get("user-agent") ?? "") !== null;
}

function isMarkdown(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/markdown");
}

function isAgentText(response: Response): boolean {
  if (response.status === 304 || (response.status >= 300 && response.status < 400 && response.headers.has("location"))) {
    return true;
  }
  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  return type.startsWith("text/markdown") || type.startsWith("text/plain");
}

function passThrough(upstream: Response, siteOrigin: string): Response {
  const headers = new Headers(upstream.headers);
  for (const name of DROPPED_RESPONSE_HEADERS) {
    headers.delete(name);
  }
  // Keep redirects, like /blog/.well-known/llms.txt -> /blog/llms.txt, on your frontend.
  const location = headers.get("location");
  if (location) {
    const target = new URL(location, siteOrigin);
    if (target.origin === siteOrigin && !target.pathname.startsWith("//")) {
      headers.set("location", `${target.pathname}${target.search}`);
    }
  }
  headers.append("vary", "Accept, User-Agent");
  return new Response(upstream.status === 304 || upstream.status === 204 ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}
