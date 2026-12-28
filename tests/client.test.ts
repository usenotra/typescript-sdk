import { expect, test } from "bun:test";

import {
  Notra,
  NotraAPIError,
  NotraConnectionError,
  NotraRateLimitError,
  NotraTimeoutError,
  VERSION,
  type NotraOptions,
} from "../src/index.js";

type Reply = Response | Error | ((init: RequestInit) => Promise<Response>);

function client(replies: Reply[], options: NotraOptions = {}) {
  const calls: Array<{ url: URL; init: RequestInit; headers: Headers }> = [];
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: new URL(String(input)), init, headers: new Headers(init.headers) });
    const reply = replies.shift();
    if (reply === undefined || reply instanceof Error) {
      throw reply ?? new Error("No reply left");
    }
    return typeof reply === "function" ? reply(init) : reply;
  };
  return { notra: new Notra({ apiKey: "ntr_test", fetch, ...options }), calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const busy = (status: number) => json({ error: "Busy", limit: 1, remaining: 0, reset: 9 }, status, { "retry-after": "0" });

test("builds each request from the method's parameters and the client options", async () => {
  let token = 0;
  const { notra, calls } = client([json({ post: null }), json({ posts: [] }), json({}, 201)], {
    apiKey: async () => `token_${++token}`,
    organization: "acme",
    baseUrl: "https://proxy.example/notra//",
  });
  await notra.content.getPost({ postId: "a b/c" });
  await notra.content.listPosts({ limit: 10, sort: "desc" });
  await notra.content.createPost({ body: { title: "Hi", contentType: "changelog" } });

  expect(calls.map((call) => `${call.init.method} ${call.url}`)).toEqual([
    "GET https://proxy.example/notra/v1/posts/a%20b%2Fc",
    "GET https://proxy.example/notra/v1/posts?sort=desc&limit=10",
    "POST https://proxy.example/notra/v1/posts",
  ]);
  expect(calls.map((call) => call.headers.get("authorization"))).toEqual(["Bearer token_1", "Bearer token_2", "Bearer token_3"]);
  expect(calls[0]?.headers.get("x-notra-organization-id")).toBe("acme");
  expect(calls[0]?.headers.get("user-agent")).toBe(`@usenotra/sdk/${VERSION}`);
  expect(JSON.parse(String(calls[2]?.init.body))).toEqual({ title: "Hi", contentType: "changelog" });
  await expect(notra.content.getPost({ postId: "" })).rejects.toThrow('Missing path parameter "postId"');
  expect(calls).toHaveLength(3);
});

test("sandbox environment and request() for endpoints the SDK doesn't know yet", async () => {
  const { notra, calls } = client([json({ ok: true }), new Response("<html>")], { environment: "sandbox" });
  expect(await notra.request("GET", "/v1/new", { query: { a: 1 } })).toEqual({ ok: true });
  expect(calls[0]?.url.toString()).toBe("https://demo-api.usenotra.com/v1/new?a=1");
  await expect(notra.request("GET", "/v1/new")).rejects.toThrow("Expected JSON");
});

test("failures become typed errors", async () => {
  const slow = () => new Promise<Response>((_resolve, reject) => setTimeout(() => reject(new Error("aborted")), 50));
  const { notra } = client(
    [
      json({ error: "Missing API key", code: "MISSING_API_KEY", recovery: "Send a key" }, 401, { "x-request-id": "req_1" }),
      busy(429),
      new TypeError("fetch failed"),
      slow,
    ],
    { maxRetries: 0, timeoutMs: 10 }
  );
  const status = () => notra.discovery.getPublicApiStatus().catch((error: unknown) => error);

  const unauthorized = await status();
  expect(unauthorized).toBeInstanceOf(NotraAPIError);
  expect(unauthorized).toMatchObject({ status: 401, message: "Missing API key", code: "MISSING_API_KEY", recovery: "Send a key", requestId: "req_1" });
  expect(await status()).toBeInstanceOf(NotraRateLimitError);
  expect(await status()).toBeInstanceOf(NotraConnectionError);
  expect(await status()).toBeInstanceOf(NotraTimeoutError);
});

test("retries 429 and lost answers for every method, but 5xx only when repeating is safe", async () => {
  const get = client([new TypeError("fetch failed"), busy(429), busy(503), json({ status: "ok" })], { maxRetries: 3 });
  expect(await get.notra.discovery.getPublicApiStatus()).toEqual({ status: "ok" } as never);
  expect(get.calls).toHaveLength(4);

  const post = client([busy(429), busy(503)], { maxRetries: 3 });
  const body = { title: "Hi", contentType: "changelog" } as const;
  await expect(post.notra.content.createPost({ body })).rejects.toMatchObject({ status: 503 });
  expect(post.calls).toHaveLength(2);

  const running = () => json({ error: "Still running", code: "IDEMPOTENCY_KEY_IN_PROGRESS" }, 409, { "retry-after": "0" });
  const lost = client([new TypeError("fetch failed"), running(), running(), json({}, 201), json({}, 201), json({}, 201)], { maxRetries: 1 });
  await lost.notra.content.createPost({ body });
  await lost.notra.content.createPost({ body });
  await lost.notra.content.createPost({ body }, { headers: { "idempotency-key": "mine" } });
  const keys = lost.calls.map((call) => call.headers.get("idempotency-key"));
  expect(keys).toEqual([keys[0], keys[0], keys[0], keys[0], keys[4], "mine"] as string[]);
  expect(new Set(keys).size).toBe(3);

  const stuck = client([running(), running()], { timeoutMs: 1 });
  await expect(stuck.notra.content.createPost({ body })).rejects.toMatchObject({ status: 409 });
  expect(stuck.calls).toHaveLength(1);

  const unkeyed = client([new TypeError("fetch failed"), new TypeError("fetch failed")]);
  await expect(unkeyed.notra.chats.createChat({ body: {} as never })).rejects.toBeInstanceOf(NotraConnectionError);
  await expect(unkeyed.notra.feedback.submitOrganizationFeedback({ organizationSlug: "acme", body: {} as never })).rejects.toBeInstanceOf(NotraConnectionError);
  expect(unkeyed.calls.map((call) => call.headers.has("idempotency-key"))).toEqual([false, false]);
});

test("exportGeoChecks and exportGeoCitations follow nextCursor and read JSON pages", async () => {
  const { notra, calls } = client([
    json({ checks: [{ checkId: "c1" }, { checkId: "c2" }], nextCursor: "next_1" }),
    json({ checks: [{ checkId: "c3" }], nextCursor: null }),
    json({ citations: [{ checkId: "c1", rank: 1 }], nextCursor: "next_2" }),
    json({ citations: [{ checkId: "c1", rank: 2 }], nextCursor: "next_3" }),
  ]);
  const checks = [];
  for await (const check of notra.exportGeoChecks({ projectId: "p1", since: "2026-12-01", engine: "chatgpt,perplexity" })) checks.push(check.checkId);
  expect(checks).toEqual(["c1", "c2", "c3"]);
  expect(calls.map((call) => call.url.toString())).toEqual([
    "https://api.usenotra.com/v1/projects/p1/geo/checks?since=2026-12-01&engine=chatgpt%2Cperplexity&format=json",
    "https://api.usenotra.com/v1/projects/p1/geo/checks?cursor=next_1&since=2026-12-01&engine=chatgpt%2Cperplexity&format=json",
  ]);

  const ranks = [];
  for await (const citation of notra.exportGeoCitations({ projectId: "p1", cursor: "resume", limit: 1 })) {
    ranks.push(citation.rank);
    if (ranks.length === 2) break;
  }
  expect(ranks).toEqual([1, 2]);
  expect(calls.slice(2).map((call) => call.url.searchParams.get("cursor"))).toEqual(["resume", "next_2"]);
  expect(calls).toHaveLength(4);
});

test("streams parse SSE and NDJSON across chunks, and stopping early closes the response", async () => {
  const chunked = (...chunks: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull: (controller) => controller.enqueue(new TextEncoder().encode('data: {"type":"tick"}\n\n')),
    cancel: () => {
      cancelled = true;
    },
  });
  const { notra } = client([
    new Response(chunked('data: {"type":"start"}\r', '\n\r\ndata: {"type":"text-del', 'ta","delta":"Hi"}\r\rdata: [DONE]\n\n'), {
      headers: { "x-chat-id": "c1" },
    }),
    new Response(chunked('{"type":"a"}\n{"ty', 'pe":"b"}\n[DONE]')),
    new Response(endless),
  ]);

  const chat = await notra.chats.createChat({ body: { message: "Hi" } });
  expect(chat.response.headers.get("x-chat-id")).toBe("c1");
  const chunks = [];
  for await (const chunk of chat) chunks.push(chunk);
  expect(chunks).toEqual([{ type: "start" }, { type: "text-delta", delta: "Hi" }]);
  expect(() => chat.toReadableStream()).toThrow("already consumed");

  const events = [];
  for await (const event of await notra.agent.streamAgentSessionEvents({ sessionId: "s1" })) events.push(event.type);
  expect(events).toEqual(["a", "b"]);

  for await (const _ of await notra.chats.createChat({ body: { message: "Hi" } })) break;
  expect(cancelled).toBe(true);
});

test("waitForSitePublication reads the publication until its job is done", async () => {
  const organization = { id: "org_1", slug: "acme", name: "Acme", logo: null };
  const publication = (status: string | null, pr: number | null = null) =>
    json({
      organization,
      jobId: status ? "job_1" : null,
      status,
      error: status === "failed" ? "Branch protection rejected the push" : null,
      operation: pr ? "created" : null,
      branchName: pr ? "notra/blog-launch" : null,
      path: pr ? "blog/launch.md" : null,
      pullRequestNumber: pr,
      pullRequestUrl: pr ? `https://github.com/acme/blog/pull/${pr}` : null,
      autoMerge: false,
    });

  const accepted = async () => new Response((await publication("queued").text()), { status: 202 });
  const done = client([accepted, publication("queued"), publication("running"), publication("succeeded", 42)]);
  const queued = await done.notra.sites.publishPostToSite({ siteId: "site_1", body: { postId: "post_1" } });
  expect(queued).toMatchObject({ jobId: "job_1", status: "queued", pullRequestNumber: null });
  const result = await done.notra.waitForSitePublication({ siteId: "site_1", postId: "post_1" }, { intervalMs: 1 });
  expect(result).toMatchObject({ status: "succeeded", pullRequestNumber: 42 });
  expect(done.calls.map((call) => `${call.init.method} ${call.url.pathname}`)).toEqual([
    "POST /v1/sites/site_1/publications",
    "GET /v1/sites/site_1/publications/post_1",
    "GET /v1/sites/site_1/publications/post_1",
    "GET /v1/sites/site_1/publications/post_1",
  ]);

  const ended = client([publication("failed"), publication(null)]);
  expect(await ended.notra.waitForSitePublication({ siteId: "site_1", postId: "post_1" })).toMatchObject({ status: "failed", error: "Branch protection rejected the push" });
  expect(await ended.notra.waitForSitePublication({ siteId: "site_1", postId: "post_1" })).toMatchObject({ jobId: null, status: null });
  expect(ended.calls).toHaveLength(2);

  const stuck = client([publication("queued"), publication("queued"), publication("queued")]);
  const timedOut = await stuck.notra.waitForSitePublication({ siteId: "site_1", postId: "post_1" }, { timeoutMs: 15, intervalMs: 10 }).catch((error: unknown) => error);
  expect(timedOut).toBeInstanceOf(NotraTimeoutError);
  expect((timedOut as Error).message).toContain("job_1 is still queued");

  // The deadline also stops a read that is still in flight, and the headers go with every read.
  const slowRead = (init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(publication("succeeded", 42)), 200);
      init.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  const slow = client([publication("running"), slowRead]);
  const late = await slow.notra.waitForSitePublication({ siteId: "site_1", postId: "post_1" }, { timeoutMs: 30, intervalMs: 1, headers: { "X-Notra-Organization-Id": "acme" } }).catch((error: unknown) => error);
  expect(late).toBeInstanceOf(NotraTimeoutError);
  expect(slow.calls.map((call) => call.headers.get("x-notra-organization-id"))).toEqual(["acme", "acme"]);

  const controller = new AbortController();
  const aborted = client([publication("running")]);
  const waiting = aborted.notra.waitForSitePublication({ siteId: "site_1", postId: "post_1" }, { intervalMs: 60_000, signal: controller.signal });
  setTimeout(() => controller.abort(), 5);
  await expect(waiting).rejects.toBeInstanceOf(NotraConnectionError);
});
