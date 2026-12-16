import type { SiteContentErrorCode } from "./types.js";

/** The content API answered with an error. */
export class NotraContentError extends Error {
  override name = "NotraContentError";
  readonly status: number;
  /** The API's stable error code, or `undefined` when the response wasn't the API's. */
  readonly code: SiteContentErrorCode | undefined;
  /** Seconds to wait, on 429 and 503. */
  readonly retryAfter: number | undefined;

  constructor(status: number, body: unknown, headers: Headers) {
    const error = isRecord(body) && isRecord(body["error"]) ? body["error"] : {};
    super(typeof error["message"] === "string" ? error["message"] : `Content API request failed with status ${status}`);
    this.status = status;
    this.code = typeof error["code"] === "string" ? (error["code"] as SiteContentErrorCode) : undefined;
    const retry = Number(headers.get("retry-after"));
    this.retryAfter = Number.isFinite(retry) && retry > 0 ? retry : undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
