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
import type { McpAnalyticsOptions, McpEvent } from "../src/mcp.js";
import { redactPersonalData } from "../src/tracking/mcp/capture.js";
import { MCP_SESSION_IDLE_MS } from "../src/tracking/mcp/constants.js";
import { resetSharedSessions, sharedSession } from "../src/tracking/mcp/session.js";

const servers: Array<{ stop: (force?: boolean) => void }> = [];

afterEach(() => {
  resetSharedSessions();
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

test("a caller's session ends after 30 idle minutes", () => {
  const caller = { header: (name: string) => ({ authorization: "Bearer alice", "user-agent": "claude-code" })[name] };
  const first = sharedSession(caller, 0).id;
  expect(sharedSession(caller, MCP_SESSION_IDLE_MS).id).toBe(first);
  expect(sharedSession(caller, MCP_SESSION_IDLE_MS * 2 + 1).id).not.toBe(first);
  expect(sharedSession({ header: () => undefined }, 0).id).not.toBe(first);
});

test("intents lose personal data but keep dates, times, versions and ids", () => {
  expect(
    redactPersonalData(
      "Emailing jane.doe@example.co.uk from 203.0.113.42 or 2001:db8::1, card 4242 4242 4242 4242, SSN 123-45-6789, call +4915112345678"
    )
  ).toBe("Emailing [redacted] from [redacted] or [redacted], card [redacted], SSN [redacted], call [redacted]");
  const kept = "Report for 2026-12-04 at 12:30:45 on v1.2.3, order 1234567890123, 30000 ms, card 4242 4242 4242 4241";
  expect(redactPersonalData(kept)).toBe(kept);
});
