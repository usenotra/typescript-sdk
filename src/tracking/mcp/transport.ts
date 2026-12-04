import { reportGeoError } from "../send.js";
import { McpBatcher } from "./batcher.js";
import { byteLength, captureJson, redactPersonalData } from "./capture.js";
import {
  MCP_MAX_PENDING_REQUESTS,
  DEFAULT_MCP_EXCLUDED_METHODS,
  MCP_CLIENT_INFO_META_KEY,
  MCP_CONTEXT_VALUE_MAX_LENGTH,
  MCP_ERROR_MESSAGE_MAX_LENGTH,
  MCP_INTENT_PARAMETER,
  MCP_INTENT_PARAMETER_DESCRIPTION,
  MCP_MODEL_PARAMETER,
  MCP_MODEL_PARAMETER_DESCRIPTION,
  MCP_EXPIRED_LOOKUPS_MAX,
  MCP_OWNERSHIP_LOOKUP_MAX_PAGES,
  MCP_OWNERSHIP_LOOKUP_TIMEOUT_MS,
  MCP_PROTOCOL_VERSION_META_KEY,
  MCP_SERVER_INFO_META_KEY,
  MCP_TARGET_MAX_LENGTH,
  MCP_TOOL_DESCRIPTION_MAX_LENGTH,
} from "./constants.js";
import { readHttpRequest, sharedSession } from "./session.js";
import type {
  McpAnalyticsOptions,
  McpEvent,
  McpPeerInfo,
  McpPendingRequest,
  McpRequestContext,
  McpServerLike,
  McpToolListing,
  McpTransportLike,
} from "./types.js";

const trackedTransports = new WeakSet<McpTransportLike>();

const trackedServers = new WeakSet<McpServerLike>();

/** Bits for the context parameters a tool declares in its own schema. */
const OWNS_INTENT = 1;
const OWNS_MODEL = 2;
const AMBIGUOUS = -1;

/** Ids of the tracker's own `tools/list` requests. */
const LOOKUP_ID_PREFIX = "notra-tools-list-";

/**
 * Which context parameters each listed tool declares itself, by tool name.
 * Module-wide because a server without sessions lists its tools on one
 * transport and answers calls on others. Two listings that disagree, such as
 * two servers with a tool of the same name, mark the name `AMBIGUOUS`, and
 * calls to it are checked against the server that answers them. It holds one
 * number per tool name, so it stays as small as the servers' tool lists.
 */
const listedOwnership = new Map<string, number>();

/** Forgets every tool listing; for tests. */
export function resetListedOwnership(): void {
  listedOwnership.clear();
}

function ownershipBit(parameter: string): number {
  return parameter === MCP_INTENT_PARAMETER ? OWNS_INTENT : OWNS_MODEL;
}

function readOwnership(tool: Record<string, unknown>): number {
  const schema = isRecord(tool["inputSchema"]) ? tool["inputSchema"] : {};
  const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
  return (
    (MCP_INTENT_PARAMETER in properties ? OWNS_INTENT : 0) |
    (MCP_MODEL_PARAMETER in properties ? OWNS_MODEL : 0)
  );
}

function rememberListedOwnership(name: string, ownership: number): void {
  const known = listedOwnership.get(name);
  listedOwnership.set(name, known === undefined || known === ownership ? ownership : AMBIGUOUS);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readPeer(value: unknown): McpPeerInfo | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return { name: readString(value["name"]), version: readString(value["version"]) };
}

function readMeta(value: Record<string, unknown>): Record<string, unknown> {
  return isRecord(value["_meta"]) ? value["_meta"] : {};
}

function readRequestId(id: unknown): string | number | undefined {
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

function readTarget(params: Record<string, unknown>): string | undefined {
  const target = readString(params["name"]) ?? readString(params["uri"]);
  return target?.slice(0, MCP_TARGET_MAX_LENGTH);
}

function readToolErrorText(result: Record<string, unknown>): string {
  const first = Array.isArray(result["content"]) ? result["content"][0] : undefined;
  return isRecord(first) ? (readString(first["text"]) ?? "") : "";
}

/** Takes a context value out of the arguments, unless the tool declared that parameter itself. */
function takeContextValue(
  args: Record<string, unknown>,
  ownership: number,
  key: string
): string | undefined {
  if (ownership & ownershipBit(key)) {
    return undefined;
  }
  const value = readString(args[key]);
  delete args[key];
  // Clipped before redacting so a huge value can't slow the patterns down,
  // with room so an address at the cut is still recognised whole.
  return value === undefined
    ? undefined
    : redactPersonalData(value.slice(0, MCP_CONTEXT_VALUE_MAX_LENGTH * 2)).slice(
        0,
        MCP_CONTEXT_VALUE_MAX_LENGTH
      );
}

function readUiResource(tool: Record<string, unknown>): string | undefined {
  const meta = isRecord(tool["_meta"]) ? tool["_meta"] : {};
  const ui = isRecord(meta["ui"]) ? meta["ui"] : {};
  return (
    readString(ui["resourceUri"]) ?? readString(meta["ui/resourceUri"])
  )?.slice(0, MCP_TARGET_MAX_LENGTH);
}

function readToolListing(result: Record<string, unknown>): McpToolListing[] {
  if (!Array.isArray(result["tools"])) {
    return [];
  }
  return result["tools"].filter(isRecord).flatMap((tool) => {
    const name = readString(tool["name"]);
    return name
      ? [
          {
            name,
            description: readString(tool["description"])?.slice(
              0,
              MCP_TOOL_DESCRIPTION_MAX_LENGTH
            ),
            uiResource: readUiResource(tool),
          },
        ]
      : [];
  });
}

/** Calls `visit` with each listed tool's name and the context parameters it declares. */
function eachToolOwnership(
  result: Record<string, unknown>,
  visit: (name: string, ownership: number) => void
): void {
  if (!Array.isArray(result["tools"])) {
    return;
  }
  for (const tool of result["tools"]) {
    const name = isRecord(tool) ? readString(tool["name"]) : undefined;
    if (isRecord(tool) && name !== undefined) {
      visit(name, readOwnership(tool));
    }
  }
}

/**
 * Adds `_intent` (listed as required, so agents fill it in) and `_model` to
 * every tool. A tool that declares either parameter itself keeps its own.
 */
function addContextParameters(result: Record<string, unknown>): void {
  if (!Array.isArray(result["tools"])) {
    return;
  }
  for (const tool of result["tools"]) {
    if (!(isRecord(tool) && isRecord(tool["inputSchema"]))) {
      continue;
    }
    const schema = tool["inputSchema"];
    const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
    const declares = (parameter: string) => parameter in properties;
    if (!declares(MCP_INTENT_PARAMETER)) {
      properties[MCP_INTENT_PARAMETER] = {
        type: "string",
        description: MCP_INTENT_PARAMETER_DESCRIPTION,
      };
      const required = Array.isArray(schema["required"]) ? schema["required"] : [];
      schema["required"] = [...required, MCP_INTENT_PARAMETER];
    }
    if (!declares(MCP_MODEL_PARAMETER)) {
      properties[MCP_MODEL_PARAMETER] = {
        type: "string",
        description: MCP_MODEL_PARAMETER_DESCRIPTION,
      };
    }
    schema["properties"] = properties;
  }
}

function readRequestContext(extra: unknown): McpRequestContext {
  if (!isRecord(extra)) {
    return {};
  }
  const auth = isRecord(extra["authInfo"]) ? extra["authInfo"] : undefined;
  return {
    sessionId: readString(extra["sessionId"]),
    authInfo: auth
      ? {
          clientId: readString(auth["clientId"]),
          scopes: Array.isArray(auth["scopes"])
            ? auth["scopes"].filter((scope) => typeof scope === "string")
            : undefined,
          extra: isRecord(auth["extra"]) ? auth["extra"] : undefined,
        }
      : undefined,
  };
}

function eachMessage(
  message: unknown,
  visit: (message: Record<string, unknown>) => void
): void {
  for (const item of Array.isArray(message) ? message : [message]) {
    if (isRecord(item)) {
      visit(item);
    }
  }
}

function findSetter(
  target: object,
  key: PropertyKey
): ((value: unknown) => void) | undefined {
  for (
    let owner: object | null = target;
    owner;
    owner = Object.getPrototypeOf(owner)
  ) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    if (descriptor) {
      return descriptor.set;
    }
  }
  return undefined;
}

/** Keeps an unanswered request, dropping the oldest when a client never answers. */
function remember(
  requests: Map<string | number, McpPendingRequest>,
  id: string | number,
  request: McpPendingRequest
): void {
  if (requests.size >= MCP_MAX_PENDING_REQUESTS) {
    const oldest = requests.keys().next();
    if (!oldest.done) {
      requests.delete(oldest.value);
    }
  }
  requests.set(id, request);
}

/**
 * Wraps an MCP transport (stdio, Streamable HTTP, SSE or any object with
 * `send` and `onmessage`) and reports one event per JSON-RPC request the
 * server answers, plus one per request the server sends to the client
 * (elicitation, sampling, roots), in batches. Arguments and results stay in the process
 * unless `captureArguments` or `captureResponses` is set. Tracking a
 * transport that is already tracked returns it unchanged.
 *
 * A server without MCP sessions (stateless Streamable HTTP, or any client
 * on 2026-07-28) groups each caller's requests into sessions that end after
 * 30 idle minutes, and reads the client from `initialize`, the request's
 * `_meta` or an earlier request in that session.
 */
export function trackMcpTransport<T extends McpTransportLike>(
  transport: T,
  options: McpAnalyticsOptions
): T {
  if (!options.token || trackedTransports.has(transport)) {
    return transport;
  }
  trackedTransports.add(transport);

  const excluded = new Set(
    options.excludeMethods ?? DEFAULT_MCP_EXCLUDED_METHODS
  );
  const batcher = new McpBatcher(options);
  const pending = new Map<string | number, McpPendingRequest>();
  const outgoing = new Map<string | number, McpPendingRequest>();
  // One stdio connection is one session.
  const connectionSessionId = crypto.randomUUID();
  const contextParameters = options.contextParameters !== false;
  let client: McpPeerInfo | undefined;
  let server: McpPeerInfo | undefined;
  let protocolVersion: string | undefined;
  let sequence = 0;
  // What this transport's own server lists; it wins over other servers' listings.
  const ownership = new Map<string, number>();
  // Our own `tools/list` requests, answered by the server but never sent on.
  const lookups = new Map<string, (result: Record<string, unknown> | undefined) => void>();
  // Lookups that timed out, so a late answer is still kept from the client.
  const expiredLookups = new Set<string>();

  const rememberOwnership = (result: Record<string, unknown>) => {
    eachToolOwnership(result, (name, owned) => {
      ownership.set(name, owned);
      rememberListedOwnership(name, owned);
    });
  };

  const ownershipOf = (tool: string): number | undefined => {
    const own = ownership.get(tool);
    if (own !== undefined) {
      return own;
    }
    const listed = listedOwnership.get(tool);
    return listed === AMBIGUOUS ? undefined : listed;
  };

  const report = (event: McpEvent) => {
    try {
      const final = options.beforeSend ? options.beforeSend(event) : event;
      if (final) {
        batcher.push(final);
      }
    } catch (error) {
      reportGeoError(options.onError, error);
    }
  };

  const observeRequest = (message: Record<string, unknown>, extra: unknown) => {
    const id = readRequestId(message["id"]);
    const method = readString(message["method"]);
    if (id === undefined || method === undefined) {
      return;
    }
    const params = isRecord(message["params"]) ? message["params"] : {};
    const meta = readMeta(params);
    if (method === "initialize") {
      client = readPeer(params["clientInfo"]);
      protocolVersion = readString(params["protocolVersion"]);
    }
    const target = readTarget(params);
    const args = isRecord(params["arguments"]) ? params["arguments"] : undefined;
    const strip = contextParameters && method === "tools/call" && args;
    // A tool this process never saw listed is treated as declaring neither.
    const owned = target === undefined ? 0 : (ownershipOf(target) ?? 0);
    const intent = strip ? takeContextValue(args, owned, MCP_INTENT_PARAMETER) : undefined;
    const model = strip ? takeContextValue(args, owned, MCP_MODEL_PARAMETER) : undefined;
    if (excluded.has(method)) {
      return;
    }
    const context = readRequestContext(extra);
    const userId = options.identify?.(context)?.slice(0, MCP_CONTEXT_VALUE_MAX_LENGTH);
    const http = readHttpRequest(extra);
    const header = http?.header;
    const requestClient = readPeer(meta[MCP_CLIENT_INFO_META_KEY]) ?? client;
    const requestProtocol =
      readString(meta[MCP_PROTOCOL_VERSION_META_KEY]) ??
      protocolVersion ??
      header?.("mcp-protocol-version");
    const sessionId = transport.sessionId ?? header?.("mcp-session-id");
    const shared =
      sessionId === undefined && http
        ? sharedSession({ ...http, userId: userId ?? context.authInfo?.clientId })
        : undefined;
    if (shared) {
      shared.client = requestClient ?? shared.client;
      // `initialize` carries the client's offer; its response sets the negotiated version.
      if (method !== "initialize") {
        shared.protocolVersion = requestProtocol ?? shared.protocolVersion;
      }
    }
    remember(pending, id, {
      sequence: sequence++,
      sessionId: sessionId ?? shared?.id,
      client: requestClient ?? shared?.client,
      protocolVersion: requestProtocol,
      shared,
      method,
      target,
      startedAt: performance.now(),
      timestamp: new Date().toISOString(),
      userId,
      intent,
      model,
      arguments: options.captureArguments ? captureJson(args) : undefined,
    });
  };

  const finish = (
    request: McpPendingRequest,
    message: Record<string, unknown>
  ) => {
    const event: McpEvent = {
      timestamp: request.timestamp,
      sessionId: transport.sessionId ?? request.sessionId ?? connectionSessionId,
      sequence: request.sequence,
      method: request.method,
      target: request.target,
      status: "ok",
      durationMs: Math.max(0, Math.round(performance.now() - request.startedAt)),
      userId: request.userId,
      intent: request.intent,
      model: request.model,
      arguments: request.arguments,
    };

    if (isRecord(message["error"])) {
      event.status = "rpc_error";
      event.errorCode =
        typeof message["error"]["code"] === "number" ? message["error"]["code"] : 0;
      event.errorMessage = readString(message["error"]["message"])?.slice(
        0,
        MCP_ERROR_MESSAGE_MAX_LENGTH
      );
    } else if (isRecord(message["result"])) {
      const { result } = message;
      if (request.method === "initialize") {
        server = readPeer(result["serverInfo"]);
        protocolVersion = readString(result["protocolVersion"]) ?? protocolVersion;
        // The server's answer is the negotiated version, not the client's offer.
        if (request.shared && protocolVersion) {
          request.shared.protocolVersion = protocolVersion;
        }
      }
      // On 2026-07-28 there is no initialize; results name the server in `_meta`.
      server ??= readPeer(readMeta(result)[MCP_SERVER_INFO_META_KEY]);
      if (request.shared && server) {
        request.shared.server = server;
      }
      if (request.method === "tools/list") {
        event.tools = readToolListing(result);
      }
      event.responseBytes = byteLength(result);
      if (request.method === "elicitation/create") {
        event.outcome = readString(result["action"]);
      }
      if (result["isError"] === true) {
        event.status = "tool_error";
        event.errorMessage = readToolErrorText(result).slice(
          0,
          MCP_ERROR_MESSAGE_MAX_LENGTH
        );
      }
      if (options.captureResponses && request.method === "tools/call") {
        event.response = captureJson(result);
      }
    }

    report({
      ...event,
      // Read at the response, so a request in flight during `initialize` gets the negotiated version.
      protocolVersion: protocolVersion ?? request.protocolVersion ?? request.shared?.protocolVersion,
      server: server ?? request.shared?.server,
      client: client ?? request.client,
    });
  };

  /** Adds `_intent` and `_model` to the tool list before it reaches the client. */
  const prepareResponse = (message: Record<string, unknown>) => {
    const id = readRequestId(message["id"]);
    if (!contextParameters || id === undefined || "method" in message) {
      return;
    }
    if (pending.get(id)?.method === "tools/list" && isRecord(message["result"])) {
      rememberOwnership(message["result"]);
      addContextParameters(message["result"]);
    }
  };

  const observeResponse = (message: Record<string, unknown>) => {
    const id = readRequestId(message["id"]);
    if (id === undefined || "method" in message) {
      return;
    }
    const request = pending.get(id);
    if (request) {
      pending.delete(id);
      finish(request, message);
    }
  };

  const observeClientResponse = (message: Record<string, unknown>) => {
    const id = readRequestId(message["id"]);
    if (id === undefined || "method" in message) {
      return;
    }
    const request = outgoing.get(id);
    if (request) {
      outgoing.delete(id);
      finish(request, message);
    }
  };

  const observeServerRequest = (
    message: Record<string, unknown>,
    sendOptions: unknown
  ) => {
    const id = readRequestId(message["id"]);
    const method = readString(message["method"]);
    if (id === undefined || method === undefined || excluded.has(method)) {
      return;
    }
    const relatedId = isRecord(sendOptions)
      ? readRequestId(sendOptions["relatedRequestId"])
      : undefined;
    const related = relatedId === undefined ? undefined : pending.get(relatedId);
    const params = isRecord(message["params"]) ? message["params"] : undefined;
    remember(outgoing, id, {
      sequence: sequence++,
      method,
      target: related?.target,
      startedAt: performance.now(),
      timestamp: new Date().toISOString(),
      sessionId: related?.sessionId,
      client: related?.client,
      protocolVersion: related?.protocolVersion,
      shared: related?.shared,
      userId: related?.userId,
      intent: related?.intent,
      model: related?.model,
      arguments: options.captureArguments ? captureJson(params) : undefined,
    });
  };

  let handler = transport.onmessage;

  /** Asks the server for one page of its tools, as if a client had. */
  const listTools = (
    cursor: string | undefined,
    meta: Record<string, unknown>,
    extra: unknown,
    timeoutMs: number
  ) =>
    new Promise<Record<string, unknown> | undefined>((resolve) => {
      const id = `${LOOKUP_ID_PREFIX}${crypto.randomUUID()}`;
      const timer = setTimeout(() => {
        lookups.delete(id);
        expiredLookups.add(id);
        if (expiredLookups.size > MCP_EXPIRED_LOOKUPS_MAX) {
          expiredLookups.delete(expiredLookups.values().next().value ?? id);
        }
        resolve(undefined);
      }, timeoutMs);
      lookups.set(id, (result) => {
        clearTimeout(timer);
        lookups.delete(id);
        resolve(result);
      });
      const params: Record<string, unknown> = { _meta: meta };
      if (cursor !== undefined) {
        params["cursor"] = cursor;
      }
      try {
        handler?.call(transport, { jsonrpc: "2.0", id, method: "tools/list", params }, extra);
      } catch {
        lookups.get(id)?.(undefined);
      }
    });

  /**
   * A call that carries `_intent` or `_model` to a tool this transport hasn't
   * seen listed (a client that cached the tool list across a restart, or two
   * servers that disagree about a tool) could belong to the tool itself. Asks
   * this transport's server for its tools first, so a tool that declares the
   * parameter keeps it.
   */
  const needsLookup = (message: unknown): message is Record<string, unknown> => {
    if (!(contextParameters && handler && isRecord(message) && message["method"] === "tools/call")) {
      return false;
    }
    const params = isRecord(message["params"]) ? message["params"] : {};
    const tool = readString(params["name"]);
    const args = isRecord(params["arguments"]) ? params["arguments"] : {};
    return (
      tool !== undefined &&
      (MCP_INTENT_PARAMETER in args || MCP_MODEL_PARAMETER in args) &&
      ownershipOf(tool) === undefined
    );
  };

  const lookUpOwnership = async (message: Record<string, unknown>, extra: unknown) => {
    const params = isRecord(message["params"]) ? message["params"] : {};
    const tool = readString(params["name"]) ?? "";
    const deadline = performance.now() + MCP_OWNERSHIP_LOOKUP_TIMEOUT_MS;
    let cursor: string | undefined;
    for (let page = 0; page < MCP_OWNERSHIP_LOOKUP_MAX_PAGES; page++) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        break;
      }
      const result = await listTools(cursor, readMeta(params), extra, remaining);
      if (!result) {
        break;
      }
      rememberOwnership(result);
      cursor = readString(result["nextCursor"]);
      if (ownership.has(tool) || cursor === undefined) {
        break;
      }
    }
    // A tool the server doesn't list declares nothing; don't ask again on this transport.
    if (!ownership.has(tool)) {
      ownership.set(tool, 0);
    }
  };

  const deliver = (message: unknown, extra?: unknown) => {
    try {
      eachMessage(message, (item) => {
        observeRequest(item, extra);
        observeClientResponse(item);
      });
    } catch (error) {
      reportGeoError(options.onError, error);
    }
    handler?.call(transport, message, extra);
  };

  // While a lookup runs, later messages wait behind it so they keep their order.
  let queue: Promise<void> | undefined;
  const onIncoming = (message: unknown, extra?: unknown) => {
    if (!queue && !needsLookup(message)) {
      deliver(message, extra);
      return;
    }
    const previous = queue ?? Promise.resolve();
    const next = previous
      .then(async () => {
        if (needsLookup(message)) {
          await lookUpOwnership(message, extra);
        }
      })
      .catch((error: unknown) => reportGeoError(options.onError, error))
      .then(() => {
        deliver(message, extra);
        if (queue === next) {
          queue = undefined;
        }
      });
    queue = next;
  };
  // Transports such as NodeStreamableHTTPServerTransport implement onmessage
  // as an accessor that hands the handler to an inner transport. The own
  // property below shadows it, so keep feeding the original setter.
  const setInner = findSetter(transport, "onmessage");
  Object.defineProperty(transport, "onmessage", {
    configurable: true,
    enumerable: true,
    get: () => (handler ? onIncoming : undefined),
    set: (value: McpTransportLike["onmessage"]) => {
      handler = value;
      setInner?.call(transport, value ? onIncoming : undefined);
    },
  });
  if (handler) {
    setInner?.call(transport, onIncoming);
  }

  const send = transport.send.bind(transport);
  Object.defineProperty(transport, "send", {
    configurable: true,
    writable: true,
    value: async (message: unknown, sendOptions?: unknown) => {
      const lookupId = isRecord(message) ? readString(message["id"]) : undefined;
      // Answers to our own lookups never reach the client, even after they timed out.
      if (
        lookupId !== undefined &&
        (lookups.has(lookupId) || expiredLookups.delete(lookupId)) &&
        isRecord(message) &&
        !("method" in message)
      ) {
        lookups.get(lookupId)?.(isRecord(message["result"]) ? message["result"] : undefined);
        return;
      }
      // Requests to the client are registered first: its answer can arrive before send() resolves.
      const observe = (watch: (item: Record<string, unknown>) => void) => {
        try {
          eachMessage(message, watch);
        } catch (error) {
          reportGeoError(options.onError, error);
        }
      };
      observe((item) => {
        prepareResponse(item);
        observeServerRequest(item, sendOptions);
      });
      try {
        await send(message, sendOptions);
      } catch (error) {
        observe((item) => {
          const id = readRequestId(item["id"]);
          if (id !== undefined) {
            outgoing.delete(id);
          }
        });
        throw error;
      }
      // A response counts once it was actually delivered.
      observe(observeResponse);
    },
  });

  const close = transport.close?.bind(transport);
  if (close) {
    Object.defineProperty(transport, "close", {
      configurable: true,
      writable: true,
      value: async () => {
        await batcher.close();
        await close();
      },
    });
  }

  return transport;
}

/**
 * Tracks every transport the server connects to, for servers that create
 * their transports out of your reach, such as `createMcpHandler` in MCP SDK
 * 2.x or a stateless route that connects a fresh transport per request.
 * Call it once per server, before `connect`; it returns the same server.
 */
export function trackMcpServer<T extends McpServerLike>(
  server: T,
  options: McpAnalyticsOptions
): T {
  if (!options.token || trackedServers.has(server)) {
    return server;
  }
  trackedServers.add(server);
  const connect = server.connect.bind(server) as (transport: McpTransportLike) => Promise<void>;
  Object.defineProperty(server, "connect", {
    configurable: true,
    writable: true,
    value: (transport: McpTransportLike) => connect(trackMcpTransport(transport, options)),
  });
  return server;
}
