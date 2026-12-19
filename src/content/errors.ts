import type { SiteContentErrorCode } from "./types.js";

/** The content API answered with an error. */
export class NotraContentError extends Error {
  override name = "NotraContentError";
  readonly status: number;
  /** The API's stable error code, or `undefined` when the response wasn't the API's. Codes added later arrive as plain strings. */
  readonly code: SiteContentErrorCode | (string & {}) | undefined;
  /** Seconds to wait, on 429 and 503. */
  readonly retryAfter: number | undefined;

  constructor(status: number, body: unknown, headers: Headers) {
    const error = isRecord(body) && isRecord(body["error"]) ? body["error"] : {};
    super(typeof error["message"] === "string" ? error["message"] : `Content API request failed with status ${status}`);
    this.status = status;
    this.code = typeof error["code"] === "string" ? error["code"] : undefined;
    this.retryAfter = retryAfter(headers.get("retry-after"));
  }
}

/** `Retry-After` in seconds or as an HTTP date. */
function retryAfter(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const seconds = Number(value);
  const wait = Number.isFinite(seconds) ? seconds : (Date.parse(value) - Date.now()) / 1000;
  return Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
