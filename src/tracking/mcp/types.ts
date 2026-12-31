import type { FetchLike } from "../../fetch.js";
import type { WaitUntil } from "../types.js";

export type McpEventStatus = "ok" | "tool_error" | "rpc_error";

export interface McpPeerInfo {
  name?: string | undefined;
  version?: string | undefined;
}

export interface McpToolListing {
  name: string;
  description?: string | undefined;
  /** The `ui://` resource an MCP Apps host renders for this tool. */
  uiResource?: string | undefined;
}

export interface McpEvent {
  timestamp: string;
  sessionId: string;
  protocolVersion?: string | undefined;
  server?: McpPeerInfo | undefined;
  client?: McpPeerInfo | undefined;
  /** Order of the request within its connection, for events that share a millisecond. */
  sequence?: number | undefined;
  method: string;
  target?: string | undefined;
  status: McpEventStatus;
  errorCode?: number | undefined;
  errorMessage?: string | undefined;
  durationMs: number;
  responseBytes?: number | undefined;
  userId?: string | undefined;
  intent?: string | undefined;
  model?: string | undefined;
  arguments?: string | undefined;
  response?: string | undefined;
  /** The user's answer to an elicitation: `accept`, `decline` or `cancel`. */
  outcome?: string | undefined;
  tools?: McpToolListing[] | undefined;
}

export interface McpEventBatch {
  type: "mcp";
  events: McpEvent[];
}

/** An `McpServer` or low-level `Server` from the MCP SDK. */
export interface McpServerLike {
  connect(transport: never): Promise<void>;
}

export interface McpTransportLike {
  sessionId?: string | undefined;
  // Bivariant on purpose: real transports type `message` as their JSON-RPC message.
  onmessage?: { handler(message: unknown, extra?: unknown): void }["handler"] | undefined;
  send(message: unknown, options?: unknown): Promise<void>;
  close?: (() => Promise<void>) | undefined;
}

export interface McpRequestContext {
  authInfo?:
    | {
        clientId?: string | undefined;
        scopes?: string[] | undefined;
        extra?: Record<string, unknown> | undefined;
      }
    | undefined;
  sessionId?: string | undefined;
}

export interface McpAnalyticsOptions {
  token: string;
  endpoint?: string | undefined;
  excludeMethods?: string[] | undefined;
  /**
   * Adds `_intent` and `_model` parameters to every tool so agents say why
   * they call it and which model they run as, and strips both before your
   * handler runs. A tool that declares either parameter itself keeps it and
   * receives its value; for a tool not listed yet, the tracker asks the
   * server for its tool list first.
   * On by default; `false` leaves tool schemas unchanged.
   */
  contextParameters?: boolean | undefined;
  /** Records tool arguments with sensitive keys redacted and long strings clipped. */
  captureArguments?: boolean | undefined;
  /** Records tool results, redacted and clipped like arguments. */
  captureResponses?: boolean | undefined;
  /** Returns the user behind a request, for example from `extra.authInfo`. */
  identify?: ((context: McpRequestContext) => string | undefined) | undefined;
  /** Edits or drops an event before it is sent. */
  beforeSend?: ((event: McpEvent) => McpEvent | null) | undefined;
  waitUntil?: WaitUntil | undefined;
  flushIntervalMs?: number | undefined;
  onError?: ((error: unknown) => void) | undefined;
  fetch?: FetchLike | undefined;
}

/** `trackMcpHttp` only observes, so it takes no options that change tools or need the caller's OAuth identity. */
export type McpHttpAnalyticsOptions = Omit<
  McpAnalyticsOptions,
  "contextParameters" | "identify"
>;

/** The parts of a Hono context the middleware reads. */
export interface McpHttpContext {
  req: { raw: Request };
  res: Response;
}

export type McpHttpMiddleware = (
  context: McpHttpContext,
  next: () => Promise<void>
) => Promise<void>;

export interface McpPendingRequest {
  sequence: number;
  sessionId?: string | undefined;
  client?: McpPeerInfo | undefined;
  protocolVersion?: string | undefined;
  /** The caller's session on a server without MCP sessions; shared across transports. */
  shared?:
    | {
        client?: McpPeerInfo | undefined;
        server?: McpPeerInfo | undefined;
        protocolVersion?: string | undefined;
      }
    | undefined;
  method: string;
  target?: string | undefined;
  startedAt: number;
  timestamp: string;
  userId?: string | undefined;
  intent?: string | undefined;
  model?: string | undefined;
  arguments?: string | undefined;
}
