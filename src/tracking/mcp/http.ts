import { reportGeoError } from "../send.js";
import { trackPendingReply } from "./batcher.js";
import { MCP_SSE_DATA_PREFIX, MCP_SUBSCRIPTION_METHOD } from "./constants.js";
import { trackMcpTransport } from "./transport.js";
import type {
  McpHttpAnalyticsOptions,
  McpHttpMiddleware,
  McpTransportLike,
} from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Reads a copy of the JSON-RPC message, so the server still gets the body. */
async function readRequestMessage(request: Request): Promise<unknown> {
  if (
    request.method !== "POST" ||
    !request.headers.get("content-type")?.includes("application/json")
  ) {
    return undefined;
  }
  try {
    const message = parseJson(await request.clone().text());
    const items = Array.isArray(message) ? message : [message];
    // A subscription's reply stays open for as long as the client listens.
    const trackable = items.every(
      (item) =>
        isRecord(item) &&
        item["jsonrpc"] === "2.0" &&
        item["method"] !== MCP_SUBSCRIPTION_METHOD
    );
    return trackable ? message : undefined;
  } catch {
    return undefined;
  }
}

/** Passes each JSON-RPC message of a JSON or SSE reply to `visit` as it arrives. */
async function readReply(
  response: Response,
  signal: AbortSignal,
  visit: (message: unknown) => Promise<void>
): Promise<void> {
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    await visit(parseJson(await response.text()));
    return;
  }
  if (!(type.includes("text/event-stream") && response.body)) {
    return;
  }
  const reader = response.body.getReader();
  // Our copy would otherwise keep the tool running after the client left.
  const cancel = () => {
    reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) {
    cancel();
  }
  const decoder = new TextDecoder();
  let rest = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      rest += done ? `${decoder.decode()}\n` : decoder.decode(value, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith(MCP_SSE_DATA_PREFIX)) {
          await visit(parseJson(line.slice(MCP_SSE_DATA_PREFIX.length)));
        }
      }
      if (done) {
        return;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * Hono-style middleware for frameworks that create their MCP server and
 * transports out of your reach, such as mcp-use. It reads each JSON-RPC
 * request and its reply and reports the same events as `trackMcpTransport`,
 * without changing either. That is why it can't add `_intent` and `_model`
 * to your tools, and `identify` has no OAuth identity to read.
 */
export function trackMcpHttp(options: McpHttpAnalyticsOptions): McpHttpMiddleware {
  return async (context, next) => {
    const request = context.req.raw;
    const message = options.token ? await readRequestMessage(request) : undefined;
    if (message === undefined) {
      await next();
      return;
    }
    const sink: McpTransportLike = {
      onmessage: () => undefined,
      send: async () => undefined,
      close: async () => undefined,
    };
    const transport = trackMcpTransport(sink, {
      ...options,
      contextParameters: false,
      // The reply is still being read when this returns; `reported` covers both.
      waitUntil: undefined,
    });
    transport.onmessage?.(message, { request });
    await next();
    try {
      const reported = readReply(context.res.clone(), request.signal, (reply) =>
        transport.send(reply)
      )
        .catch((error: unknown) => reportGeoError(options.onError, error))
        .then(() => transport.close?.());
      trackPendingReply(reported);
      options.waitUntil?.(reported);
    } catch (error) {
      reportGeoError(options.onError, error);
    }
  };
}
