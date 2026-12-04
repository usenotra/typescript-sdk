import { Client as ClientV2, StreamableHTTPClientTransport as HttpClientV2 } from "@modelcontextprotocol/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { McpServer as McpServerV2, createMcpHandler } from "@modelcontextprotocol/server";
import { afterEach, expect, test } from "bun:test";
import { z } from "zod";

import { flushMcpEvents, trackMcpServer, trackMcpTransport } from "../src/mcp.js";
import type { McpAnalyticsOptions, McpEvent, McpTransportLike } from "../src/mcp.js";
import { redactPersonalData } from "../src/tracking/mcp/capture.js";
import { MCP_SESSION_IDLE_MS } from "../src/tracking/mcp/constants.js";
import { resetSharedSessions, sharedSession } from "../src/tracking/mcp/session.js";
import { resetListedOwnership } from "../src/tracking/mcp/transport.js";

const servers: Array<{ stop: (force?: boolean) => void }> = [];

afterEach(() => {
  resetSharedSessions();
  resetListedOwnership();
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
});

function collect() {
  const events: McpEvent[] = [];
  const options: McpAnalyticsOptions = {
    token: "t",
    fetch: async (_input, init) => {
      events.push(...(JSON.parse(String(init?.body)) as { events: McpEvent[] }).events);
      return new Response(null, { status: 202 });
    },
  };
  return { events, options };
}

function serve(handler: (request: Request) => Promise<Response>): URL {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  servers.push(server);
  return new URL(`http://127.0.0.1:${server.port}/mcp`);
}

function docsServer<T extends McpServer | McpServerV2>(server: T, seen: string[][] = []): T {
  const search = async (args: Record<string, unknown>) => {
    seen.push(Object.keys(args));
    return { content: [{ type: "text" as const, text: "found" }] };
  };
  if (server instanceof McpServer) {
    server.registerTool("search_docs", { inputSchema: { query: z.string() } }, search);
  } else {
    server.registerTool("search_docs", { inputSchema: z.object({ query: z.string() }) }, search);
  }
  return server;
}

const headers = (authorization: string) => ({ requestInit: { headers: { authorization, "user-agent": "claude-code/2.1.0" } } });

async function useDocs(client: Client | ClientV2, intent?: string) {
  const { tools } = await client.listTools();
  await client.callTool({ name: "search_docs", arguments: { query: "pricing", ...(intent && { _intent: intent }) } });
  await client.callTool({ name: "search_docs", arguments: { query: "refunds" } });
  await client.close();
  return tools;
}

const summary = (events: McpEvent[]) =>
  events.map((event) => [event.method, event.sessionId, event.client?.name, event.server?.name, event.protocolVersion]);

test("a stateless server groups each caller's requests into one session with its client", async () => {
  const { events, options } = collect();
  const url = serve(async (request) => {
    const server = trackMcpServer(docsServer(new McpServer({ name: "acme", version: "3.2.0" })), options);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  });

  for (const [name, key] of [["claude-code", "alice"], ["cursor", "bob"]] as const) {
    const client = new Client({ name, version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(url, headers(`Bearer ${key}`)));
    await useDocs(client);
  }
  await flushMcpEvents();

  const alice = events.filter((event) => event.client?.name === "claude-code");
  const bob = events.filter((event) => event.client?.name === "cursor");
  expect(alice.map((event) => event.method)).toEqual(["initialize", "tools/list", "tools/call", "tools/call"]);
  expect(new Set(alice.map((event) => event.sessionId)).size).toBe(1);
  expect(new Set(bob.map((event) => event.sessionId)).size).toBe(1);
  expect(alice[0]?.sessionId).not.toBe(bob[0]?.sessionId);
  expect(events.every((event) => event.server?.name === "acme" && event.protocolVersion === "2025-11-25")).toBe(true);
});

test("createMcpHandler on 2026-07-28 reads the client from _meta and keeps the session", async () => {
  const { events, options } = collect();
  const handler = createMcpHandler(() => trackMcpServer(docsServer(new McpServerV2({ name: "acme", version: "3.2.0" })), options));
  const url = serve((request) => handler.fetch(request));

  const client = new ClientV2(
    { name: "claude-code", version: "2.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } }
  );
  await client.connect(new HttpClientV2(url, headers("Bearer alice")));
  await useDocs(client);
  await flushMcpEvents();

  expect(events.map((event) => event.method)).toEqual(["server/discover", "tools/list", "tools/call", "tools/call"]);
  const [first] = summary(events);
  expect(summary(events)).toEqual(events.map((event) => [event.method, first?.[1], "claude-code", "acme", "2026-07-28"]));
});

test("stateful and stdio transports keep their own sessions", async () => {
  const { events, options } = collect();
  const stateful = trackMcpServer(docsServer(new McpServer({ name: "acme", version: "3.2.0" })), options);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => "mcp-session-1", enableJsonResponse: true });
  await stateful.connect(transport);
  const http = new Client({ name: "claude-code", version: "1.0.0" });
  await http.connect(new StreamableHTTPClientTransport(serve((request) => transport.handleRequest(request)), headers("Bearer alice")));
  await useDocs(http);

  for (let run = 0; run < 2; run++) {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await docsServer(new McpServer({ name: "acme", version: "3.2.0" })).connect(trackMcpTransport(serverSide, options));
    const stdio = new Client({ name: "codex", version: "1.0.0" });
    await stdio.connect(clientSide);
    await useDocs(stdio);
  }
  await flushMcpEvents();

  const sessions = (client: string) => new Set(events.filter((event) => event.client?.name === client).map((event) => event.sessionId));
  expect([...sessions("claude-code")]).toEqual(["mcp-session-1"]);
  // Each stdio connection is its own session.
  expect(sessions("codex").size).toBe(2);
});

test("agents are asked for _intent by default; it is stripped, redacted and recorded", async () => {
  const { events, options } = collect();
  const seen: string[][] = [];
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await docsServer(new McpServer({ name: "acme", version: "3.2.0" }), seen).connect(trackMcpTransport(serverSide, options));
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  await client.connect(clientSide);
  const tools = await useDocs(client, "Finding pricing for jane@example.com, phone +1 (555) 123-4567");
  await flushMcpEvents();

  const schema = tools[0]?.inputSchema;
  expect(Object.keys(schema?.properties ?? {})).toEqual(["query", "_intent", "_model"]);
  expect(schema?.required).toEqual(["query", "_intent"]);
  expect(seen).toEqual([["query"], ["query"]]);
  expect(events.filter((event) => event.method === "tools/call").map((event) => event.intent)).toEqual([
    "Finding pricing for [redacted], phone [redacted]",
    undefined,
  ]);
});

test("contextParameters: false and tools that declare _intent themselves keep their schema and arguments", async () => {
  const run = async (options: McpAnalyticsOptions, register: (server: McpServer, seen: unknown[]) => void) => {
    const seen: unknown[] = [];
    const server = new McpServer({ name: "acme", version: "3.2.0" });
    register(server, seen);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(trackMcpTransport(serverSide, options));
    const client = new Client({ name: "claude-code", version: "1.0.0" });
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    await client.callTool({ name: tools[0]?.name ?? "", arguments: { query: "pricing", _intent: "Planning a sprint" } });
    await client.close();
    return { tools, seen };
  };

  const off = collect();
  const plain = await run({ ...off.options, contextParameters: false }, (server, seen) =>
    server.registerTool("search_docs", { inputSchema: { query: z.string() } }, async (args) => {
      seen.push(args);
      return { content: [] };
    })
  );
  expect(Object.keys(plain.tools[0]?.inputSchema.properties ?? {})).toEqual(["query"]);

  const own = collect();
  const declared = await run(own.options, (server, seen) =>
    server.registerTool("plan", { inputSchema: { query: z.string(), _intent: z.string() } }, async (args) => {
      seen.push(args);
      return { content: [] };
    })
  );
  expect(declared.tools[0]?.inputSchema.required).toEqual(["query", "_intent"]);
  expect(declared.seen).toEqual([{ query: "pricing", _intent: "Planning a sprint" }]);
  await flushMcpEvents();
  expect(own.events.find((event) => event.method === "tools/call")?.intent).toBeUndefined();
});

test("a call before any tools/list still leaves a tool its own _intent", async () => {
  const { events, options } = collect();
  const seen: Record<string, unknown>[] = [];
  const register = <T extends McpServer | McpServerV2>(server: T): T => {
    const handle = (args: Record<string, unknown>) => {
      seen.push(args);
      return { content: [] };
    };
    if (server instanceof McpServer) {
      server.registerTool("plan", { inputSchema: { _intent: z.string() } }, handle);
      server.registerTool("search_docs", { inputSchema: { query: z.string() } }, handle);
    } else {
      server.registerTool("plan", { inputSchema: z.object({ _intent: z.string() }) }, handle);
      server.registerTool("search_docs", { inputSchema: z.object({ query: z.string() }) }, handle);
    }
    return server;
  };
  const callBoth = async (client: Client | ClientV2) => {
    await client.callTool({ name: "plan", arguments: { _intent: "Q3 roadmap" } });
    await client.callTool({ name: "search_docs", arguments: { query: "pricing", _intent: "Finding plans for a user" } });
    await client.close();
  };

  // A client that cached the tool list calls a server that just started.
  const v1 = serve(async (request) => {
    const server = trackMcpServer(register(new McpServer({ name: "acme", version: "3.2.0" })), options);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  });
  const legacy = new Client({ name: "claude-code", version: "1.0.0" });
  await legacy.connect(new StreamableHTTPClientTransport(v1, headers("Bearer alice")));
  await callBoth(legacy);

  resetListedOwnership();
  const handler = createMcpHandler(() => trackMcpServer(register(new McpServerV2({ name: "acme", version: "3.2.0" })), options));
  const modern = new ClientV2({ name: "claude-code", version: "2.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await modern.connect(new HttpClientV2(serve((request) => handler.fetch(request)), headers("Bearer alice")));
  await callBoth(modern);
  await flushMcpEvents();

  const expected = [{ _intent: "Q3 roadmap" }, { query: "pricing" }];
  expect(seen).toEqual([...expected, ...expected]);
  const calls = events.filter((event) => event.method === "tools/call");
  expect(calls.map((event) => [event.target, event.intent])).toEqual([
    ["plan", undefined],
    ["search_docs", "Finding plans for a user"],
    ["plan", undefined],
    ["search_docs", "Finding plans for a user"],
  ]);
  // The lookup is the tracker's own; it is not reported.
  expect(events.some((event) => event.method === "tools/list")).toBe(false);
});

test("two servers with a tool of the same name each keep their own schema", async () => {
  const { events, options } = collect();
  const seen: Record<string, Record<string, unknown>[]> = { own: [], plain: [] };
  const connect = async (kind: "own" | "plain") => {
    const server = new McpServer({ name: kind, version: "1.0.0" });
    const shape = kind === "own" ? { query: z.string(), _intent: z.string() } : { query: z.string() };
    server.registerTool("search_docs", { inputSchema: shape }, async (args: Record<string, unknown>) => {
      seen[kind]?.push(args);
      return { content: [] };
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(trackMcpTransport(serverSide, options));
    const client = new Client({ name: "claude-code", version: "1.0.0" });
    await client.connect(clientSide);
    return client;
  };
  const own = await connect("own");
  const plain = await connect("plain");
  await own.listTools();
  await plain.listTools();
  const args = { query: "pricing", _intent: "Comparing plans" };
  await own.callTool({ name: "search_docs", arguments: { ...args } });
  await plain.callTool({ name: "search_docs", arguments: { ...args } });

  // A third connection never lists tools, so its server is asked.
  const fresh = await connect("plain");
  await fresh.callTool({ name: "search_docs", arguments: { ...args } });
  await Promise.all([own.close(), plain.close(), fresh.close()]);
  await flushMcpEvents();

  expect(seen).toEqual({ own: [args], plain: [{ query: "pricing" }, { query: "pricing" }] });
  expect(events.filter((event) => event.method === "tools/call").map((event) => [event.server?.name, event.intent])).toEqual([
    ["own", undefined],
    ["plain", "Comparing plans"],
    ["plain", "Comparing plans"],
  ]);
});

test("trackMcpServer tracks each server once", async () => {
  const { events, options } = collect();
  const server = docsServer(new McpServer({ name: "acme", version: "3.2.0" }));
  expect(trackMcpServer(trackMcpServer(server, options), options)).toBe(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  await client.connect(clientSide);
  await useDocs(client);
  await flushMcpEvents();
  expect(events.map((event) => event.method)).toEqual(["initialize", "tools/list", "tools/call", "tools/call"]);
});

test("a caller's session ends after 30 idle minutes and each route keeps its own", () => {
  const header = (name: string) => ({ authorization: "Bearer alice", "user-agent": "claude-code" })[name];
  const caller = { header, path: "/docs/mcp" };
  const first = sharedSession(caller, 0);
  first.server = { name: "docs" };
  // A request still in flight holds `first`; later hits must update the same object.
  expect(sharedSession(caller, MCP_SESSION_IDLE_MS)).toBe(first);
  expect(sharedSession({ header, path: "/billing/mcp" }, MCP_SESSION_IDLE_MS).id).not.toBe(first.id);
  expect(sharedSession(caller, MCP_SESSION_IDLE_MS * 2 + 1).id).not.toBe(first.id);
  expect(sharedSession({ header: () => undefined, path: "/docs/mcp" }, 0).id).not.toBe(first.id);
});

test("a stateless session records the negotiated protocol, not the client's offer", async () => {
  const { events, options } = collect();
  const handle = async (message: unknown) => {
    const sink: McpTransportLike = { onmessage: () => undefined, send: async () => undefined };
    const transport = trackMcpTransport(sink, options);
    const extra = { requestInfo: { headers: { authorization: "Bearer alice", "user-agent": "claude-code" }, url: new URL("http://x/mcp") } };
    transport.onmessage?.(message, extra);
    return transport;
  };
  const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2099-01-01", clientInfo: { name: "claude-code" } } });
  await init.send({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25", serverInfo: { name: "acme" } } });
  const call = await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_docs", arguments: {} } });
  await call.send({ jsonrpc: "2.0", id: 2, result: { content: [] } });
  await flushMcpEvents();
  expect(events.map((event) => [event.method, event.protocolVersion, event.server?.name, event.client?.name])).toEqual([
    ["initialize", "2025-11-25", "acme", "claude-code"],
    ["tools/call", "2025-11-25", "acme", "claude-code"],
  ]);
});

test("intents lose personal data but keep dates, times, versions and ids", () => {
  expect(
    redactPersonalData(
      "Emailing jane.doe@example.co.uk from 203.0.113.42 or 2001:db8::1, card 4242 4242 4242 4242, SSN 123-45-6789, call +4915112345678"
    )
  ).toBe("Emailing [redacted] from [redacted] or [redacted], card [redacted], SSN [redacted], call [redacted]");
  // Two numbers side by side match as one longer number and are still redacted.
  expect(redactPersonalData("Call 555-123-4567 555-987-6543 today")).toBe("Call [redacted] today");
  expect(redactPersonalData("Called 555-123-4567 2026-12-04 about it")).toBe("Called [redacted] 2026-12-04 about it");
  const kept = "Report for 2026-11-01 2026-11-30 at 12:30:45 on v1.2.3, order 1234567890123, 30000 ms";
  expect(redactPersonalData(kept)).toBe(kept);
});

test("redacting a huge intent stays fast", () => {
  const started = performance.now();
  redactPersonalData(`${"a".repeat(200_000)} done`);
  expect(performance.now() - started).toBeLessThan(250);
});
