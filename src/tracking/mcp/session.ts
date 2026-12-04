import {
  MCP_SESSION_IDLE_MS,
  MCP_SESSION_MAX_ENTRIES,
} from "./constants.js";
import type { McpPeerInfo } from "./types.js";

export type HeaderReader = (name: string) => string | undefined;

export interface SharedSession {
  id: string;
  lastSeen: number;
  client?: McpPeerInfo | undefined;
  server?: McpPeerInfo | undefined;
  protocolVersion?: string | undefined;
}

export interface SessionCaller {
  /** The `identify` result or the OAuth client id. */
  userId?: string | undefined;
  header: HeaderReader;
}

const sessions = new Map<string, SharedSession>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** cyrb53: a fast 53-bit string hash, so raw credentials never sit in the map. */
function hash(value: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * Reads request headers from the `extra` an HTTP transport passes to
 * `onmessage`: `requestInfo.headers` on MCP SDK 1.x, a `Request` on 2.x.
 * Returns undefined for transports without HTTP, such as stdio.
 */
export function readHeaders(extra: unknown): HeaderReader | undefined {
  if (!isRecord(extra)) {
    return undefined;
  }
  const request = extra["request"];
  if (typeof Request !== "undefined" && request instanceof Request) {
    return (name) => request.headers.get(name) ?? undefined;
  }
  const info = extra["requestInfo"];
  const headers = isRecord(info) ? info["headers"] : undefined;
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return (name) => headers.get(name) ?? undefined;
  }
  if (isRecord(headers)) {
    return (name) => {
      const value = headers[name] ?? headers[name.toLowerCase()];
      if (Array.isArray(value)) {
        return typeof value[0] === "string" ? value[0] : undefined;
      }
      return typeof value === "string" ? value : undefined;
    };
  }
  return undefined;
}

function callerKey({ userId, header }: SessionCaller): string {
  const authorization = header("authorization") ?? "";
  // Without any credential, the address keeps anonymous callers that share a
  // user agent apart.
  const address =
    userId || authorization
      ? ""
      : (header("x-forwarded-for")?.split(",")[0]?.trim() ?? header("x-real-ip") ?? "");
  return hash(
    JSON.stringify([userId ?? "", authorization, address, header("user-agent") ?? ""])
  );
}

/**
 * The session for a request on a server that keeps no MCP session: clients
 * on 2026-07-28 send no `Mcp-Session-Id`, and stateless 2025-era servers
 * build a fresh transport for every request. Requests from the same caller
 * (user, credential and user agent) share an id until
 * `MCP_SESSION_IDLE_MS` passes without one. The session also remembers the
 * client and server from `initialize`, which happens only once.
 */
export function sharedSession(caller: SessionCaller, now = Date.now()): SharedSession {
  const key = callerKey(caller);
  const existing = sessions.get(key);
  sessions.delete(key);
  const session: SharedSession =
    existing && now - existing.lastSeen <= MCP_SESSION_IDLE_MS
      ? { ...existing, lastSeen: now }
      : { id: crypto.randomUUID(), lastSeen: now };
  sessions.set(key, session);
  // Every hit re-inserts its key, so the first key is the least recently seen.
  while (sessions.size > MCP_SESSION_MAX_ENTRIES) {
    const oldest = sessions.keys().next();
    if (oldest.done) {
      break;
    }
    sessions.delete(oldest.value);
  }
  return session;
}

/** Forgets every shared session; for tests. */
export function resetSharedSessions(): void {
  sessions.clear();
}
