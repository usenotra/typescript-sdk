import { expect, test } from "bun:test";

import { createSiteAgentProxy } from "../src/sites.js";

function proxy(reply: (url: URL, init: RequestInit) => Response) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const handle = createSiteAgentProxy({
    site: "https://acme.notra.site",
    fetch: async (input, init = {}) => {
      const url = new URL(input);
      calls.push({ url, init });
      return reply(url, init);
    },
  });
  return { handle, calls };
}

const markdown = (body = "# Launch") => new Response(body, { headers: { "content-type": "text/markdown; charset=utf-8" } });
const page = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  new Request(`https://www.acme.com${path}`, { method, headers });

test("browsers and pages outside the sections never reach Notra", async () => {
  const { handle, calls } = proxy(() => markdown());
  expect(await handle(page("/blog/launch", { accept: "text/html", "user-agent": "Mozilla/5.0" }))).toBeUndefined();
  expect(await handle(page("/pricing.md"))).toBeUndefined();
  expect(await handle(page("/blog/launch", { accept: "text/markdown" }, "POST"))).toBeUndefined();
  expect(calls).toHaveLength(0);
});

test("llms.txt, .md pages and agent search come from Notra with the frontend as forwarded host", async () => {
  const { handle, calls } = proxy((url) =>
    url.pathname.endsWith("llms.txt") ? new Response("# Acme", { headers: { "content-type": "text/plain" } }) : markdown()
  );
  for (const path of ["/blog/llms.txt", "/changelog/llms-full.txt", "/blog/launch.md", "/blog/.well-known/search?q=pricing"]) {
    const response = await handle(page(path, { "user-agent": "curl/8", cookie: "session=secret", authorization: "Bearer x" }));
    expect(response?.status).toBe(200);
  }
  expect(calls.map(({ url }) => `${url.origin}${url.pathname}${url.search}`)).toEqual([
    "https://acme.notra.site/blog/llms.txt",
    "https://acme.notra.site/changelog/llms-full.txt",
    "https://acme.notra.site/blog/launch.md",
    "https://acme.notra.site/blog/.well-known/search?q=pricing",
  ]);
  const sent = new Headers(calls[0]?.init.headers);
  expect(sent.get("x-forwarded-host")).toBe("www.acme.com");
  // The visitor's session stays on your domain.
  expect(sent.get("cookie")).toBeNull();
  expect(sent.get("authorization")).toBeNull();
  expect(calls[0]?.init.redirect).toBe("manual");
});

test("an agent asking for a page gets Notra's Markdown; HTML from Notra falls through to the frontend", async () => {
  let html = false;
  const { handle } = proxy(() => (html ? new Response("<p>x</p>", { headers: { "content-type": "text/html" } }) : markdown()));
  const byAccept = await handle(page("/blog/launch", { accept: "text/markdown" }));
  expect(await byAccept?.text()).toBe("# Launch");
  expect(byAccept?.headers.get("vary")).toContain("Accept");
  expect(await handle(page("/blog/launch", { "user-agent": "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)" }))).toBeDefined();
  html = true;
  expect(await handle(page("/blog/launch", { accept: "text/markdown" }))).toBeUndefined();
});

test("a redirect to Notra's own host stays on the frontend, and a failure falls through", async () => {
  const errors: unknown[] = [];
  const redirecting = createSiteAgentProxy({
    site: "https://acme.notra.site",
    fetch: async () => new Response(null, { status: 308, headers: { location: "https://acme.notra.site/blog/llms.txt" } }),
  });
  const moved = await redirecting(page("/blog/.well-known/llms.txt"));
  expect(moved?.status).toBe(308);
  expect(moved?.headers.get("location")).toBe("/blog/llms.txt");
  const down = createSiteAgentProxy({
    site: "https://acme.notra.site",
    sections: ["news/"],
    fetch: async () => {
      throw new Error("offline");
    },
    onError: (error) => errors.push(error),
  });
  expect(await down(page("/news/llms.txt"))).toBeUndefined();
  expect(errors).toHaveLength(1);
});

test("a site at the root, a self-hosted frontend behind a proxy, and search by QUERY", async () => {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const handle = createSiteAgentProxy({
    site: "https://acme.notra.site",
    sections: ["/"],
    frontend: "https://www.acme.com",
    fetch: async (input, init = {}) => {
      calls.push({ url: new URL(input), init });
      return markdown();
    },
  });
  const internal = (path: string, init: RequestInit = {}) => new Request(`http://localhost:3000${path}`, init);
  expect((await handle(internal("/llms.txt")))?.status).toBe(200);
  expect((await handle(internal("/launch", { headers: { accept: "text/markdown" } })))?.status).toBe(200);
  expect(new Headers(calls[0]?.init.headers).get("x-forwarded-host")).toBe("www.acme.com");
  const query = await handle(
    internal("/.well-known/search", { method: "QUERY", headers: { "content-type": "application/json" }, body: '{"q":"pricing"}' })
  );
  expect(query?.status).toBe(200);
  expect(new Headers(calls[2]?.init.headers).get("content-type")).toBe("application/json");
  expect(calls[2]?.init.body).toBe('{"q":"pricing"}');
  const huge = await handle(internal("/.well-known/search", { method: "QUERY", body: "x".repeat(20_000) }));
  expect(huge?.status).toBe(413);
});

test("an agent-file path never serves Notra's HTML on the frontend's origin", async () => {
  const handle = createSiteAgentProxy({
    site: "https://acme.notra.site",
    fetch: async () =>
      new Response('<!doctype html><script src="/blog/_notra/assets/custom-script.js"></script><h1>Not found</h1>', {
        status: 404,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
  });
  for (const path of ["/blog/.well-known/search?q=x", "/blog/archive/llms.txt", "/blog/missing.md"]) {
    const response = await handle(new Request(`https://www.acme.com${path}`, { headers: { "user-agent": "GPTBot/1.0" } }));
    expect(response).toBeUndefined();
  }
});

test("agent files keep Notra's Markdown errors, plain text and redirects", async () => {
  const replies: Record<string, Response> = {
    "/blog/.well-known/search": new Response("# No query", { status: 400, headers: { "content-type": "text/markdown; charset=utf-8" } }),
    "/blog/llms.txt": new Response("# Acme", { headers: { "content-type": "text/plain; charset=utf-8" } }),
    "/blog/.well-known/llms.txt": new Response(null, { status: 308, headers: { location: "https://acme.notra.site/blog/llms.txt" } }),
  };
  const handle = createSiteAgentProxy({ site: "https://acme.notra.site", fetch: async (input) => replies[new URL(input).pathname] ?? new Response("", { status: 500 }) });
  expect((await handle(page("/blog/.well-known/search")))?.status).toBe(400);
  expect((await handle(page("/blog/llms.txt")))?.status).toBe(200);
  const redirect = await handle(page("/blog/.well-known/llms.txt"));
  expect(redirect?.status).toBe(308);
  expect(redirect?.headers.get("location")).toBe("/blog/llms.txt");
});

test("a visitor's X-Forwarded-Host never reaches Notra, and an endless QUERY body stops at the cap", async () => {
  const { handle, calls } = proxy(() => markdown());
  await handle(page("/blog/llms.txt", { "x-forwarded-host": "evil.example" }));
  expect(new Headers(calls[0]?.init.headers).get("x-forwarded-host")).toBe("www.acme.com");
  let pulled = 0;
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(4096));
    },
    cancel() {
      cancelled = true;
    },
  });
  const huge = await handle(new Request("https://www.acme.com/blog/.well-known/search", { method: "QUERY", body: endless, duplex: "half" } as RequestInit));
  expect(huge?.status).toBe(413);
  expect(cancelled).toBe(true);
  expect(pulled).toBeLessThan(10);
  expect(calls).toHaveLength(1);
});
