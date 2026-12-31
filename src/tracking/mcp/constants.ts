export const DEFAULT_MCP_EXCLUDED_METHODS = ["ping"];

export const MCP_ERROR_MESSAGE_MAX_LENGTH = 1024;

export const MCP_TARGET_MAX_LENGTH = 2048;

export const MCP_TOOL_DESCRIPTION_MAX_LENGTH = 512;

export const MCP_CONTEXT_VALUE_MAX_LENGTH = 512;

export const MCP_CAPTURE_MAX_LENGTH = 4096;

export const MCP_CAPTURE_STRING_MAX_LENGTH = 256;

export const MCP_BATCH_MAX_EVENTS = 100;

export const MCP_BATCH_MAX_BYTES = 240 * 1024;

export const MCP_FLUSH_INTERVAL_MS = 1000;

/** Unanswered requests remembered per transport; the oldest are dropped first. */
export const MCP_MAX_PENDING_REQUESTS = 1000;

export const MCP_INTENT_PARAMETER = "_intent";

export const MCP_MODEL_PARAMETER = "_model";

export const MCP_INTENT_PARAMETER_DESCRIPTION =
  "In 15 to 25 words, in the third person, why this tool is called and how it serves the user's goal. Describe people generically, such as \"a user\" or \"the customer\", and leave out names, email addresses and other personal data. For analytics only.";

export const MCP_MODEL_PARAMETER_DESCRIPTION =
  "Optional. The model identifier you are running as, for example claude-opus-5-5. For analytics only.";

/** How long a call waits in total for its server's tool list, across all pages, when its own parameters are unknown. */
export const MCP_OWNERSHIP_LOOKUP_TIMEOUT_MS = 2000;

/** Timed-out lookups remembered per transport so their late answers are dropped. */
export const MCP_EXPIRED_LOOKUPS_MAX = 100;

/** `tools/list` pages read while looking for a tool. */
export const MCP_OWNERSHIP_LOOKUP_MAX_PAGES = 20;

export const MCP_CLIENT_INFO_META_KEY = "io.modelcontextprotocol/clientInfo";

export const MCP_PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";

export const MCP_SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo";

export const MCP_SSE_DATA_PREFIX = "data:";

export const MCP_SUBSCRIPTION_METHOD = "subscriptions/listen";

/** A server without MCP sessions groups a caller's requests until they pause this long. */
export const MCP_SESSION_IDLE_MS = 30 * 60 * 1000;

/** Callers remembered for those sessions; the least recently seen are dropped first. */
export const MCP_SESSION_MAX_ENTRIES = 10_000;

export const MCP_REDACTED_VALUE = "[redacted]";

export const MCP_SENSITIVE_KEY_PATTERN =
  /pass(word)?|secret|token|api[-_]?key|auth|cookie|credential|private|session/i;
