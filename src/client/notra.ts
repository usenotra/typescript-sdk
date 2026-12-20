import {
  NotraApi,
  type GetSitePublicationParams,
  type GetSitePublicationResult,
  type ListGeoChecksParams,
  type ListGeoCitationsParams,
} from "../generated/api.js";
import type { GeoCheckExportRow, GeoCitationExportRow } from "../generated/schema.js";
import { NotraTimeoutError } from "./errors.js";
import { Transport, parseBody, sleep } from "./transport.js";
import type { GeoExportParams, HttpMethod, NotraOptions, RequestOptions, WaitForSitePublicationOptions } from "./types.js";

const PUBLICATION_TIMEOUT_MS = 5 * 60_000;
const PUBLICATION_INTERVAL_MS = 2000;
const PENDING_PUBLICATION = new Set<GetSitePublicationResult["status"]>(["queued", "running"]);

/**
 * The Notra API client.
 *
 * ```ts
 * const notra = new Notra(); // reads NOTRA_API_KEY
 * const { projects } = await notra.geo.listGeoProjects();
 * ```
 */
export class Notra extends NotraApi {
  constructor(options: NotraOptions = {}) {
    super(new Transport(options));
  }

  /**
   * Calls any endpoint with this client's auth, retries and errors, for
   * endpoints newer than this SDK version. Prefer the typed methods.
   */
  async request<T = unknown>(
    method: HttpMethod,
    path: string,
    init: { query?: Record<string, unknown>; body?: unknown } = {},
    options?: RequestOptions
  ): Promise<T> {
    const response = await this.transport.send({ method, path, query: init.query, body: init.body }, options);
    return (await parseBody(response)) as T;
  }

  /**
   * Every stored GEO answer of a project matching the filters, one row per
   * check, oldest first. Follows `nextCursor` page by page, so stop the loop
   * to stop reading. Pass `cursor` to resume a page you stopped at.
   *
   * ```ts
   * for await (const check of notra.exportGeoChecks({ projectId, since: "2026-12-01", engine: "chatgpt" })) {
   *   console.log(check.date, check.prompt, check.mentioned);
   * }
   * ```
   */
  async *exportGeoChecks(params: GeoExportParams<ListGeoChecksParams>, options?: RequestOptions): AsyncGenerator<GeoCheckExportRow> {
    let page = await this.geo.listGeoChecks({ ...params, format: "json" }, options);
    yield* page.checks;
    while (page.nextCursor) {
      page = await this.geo.listGeoChecks({ ...params, cursor: page.nextCursor, format: "json" }, options);
      yield* page.checks;
    }
  }

  /**
   * Every URL the matching stored GEO answers cited, one row per check and
   * URL, oldest first, with whether the URL is on your domains. Follows
   * `nextCursor` like `exportGeoChecks()`.
   */
  async *exportGeoCitations(params: GeoExportParams<ListGeoCitationsParams>, options?: RequestOptions): AsyncGenerator<GeoCitationExportRow> {
    let page = await this.geo.listGeoCitations({ ...params, format: "json" }, options);
    yield* page.citations;
    while (page.nextCursor) {
      page = await this.geo.listGeoCitations({ ...params, cursor: page.nextCursor, format: "json" }, options);
      yield* page.citations;
    }
  }

  /**
   * Reads a post's publication on a Site until its job is no longer queued or
   * running, and returns it: `status` is then `succeeded` (with the pull
   * request) or `failed` (with `error`), or `null` when the post was never
   * published to this Site. Throws `NotraTimeoutError` after `timeoutMs`; the
   * job keeps running.
   *
   * ```ts
   * await notra.sites.publishPostToSite({ siteId, body: { postId } });
   * const publication = await notra.waitForSitePublication({ siteId, postId });
   * ```
   */
  async waitForSitePublication(params: GetSitePublicationParams, options: WaitForSitePublicationOptions = {}): Promise<GetSitePublicationResult> {
    const { timeoutMs = PUBLICATION_TIMEOUT_MS, intervalMs = PUBLICATION_INTERVAL_MS, signal, headers } = options;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const abort = () => deadline.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) {
      abort();
    }
    let last: GetSitePublicationResult | undefined;
    try {
      for (;;) {
        last = await this.sites.getSitePublication(params, { signal: deadline.signal, headers });
        if (!PENDING_PUBLICATION.has(last.status)) {
          return last;
        }
        await sleep(intervalMs, deadline.signal);
      }
    } catch (error) {
      if (deadline.signal.aborted && !signal?.aborted) {
        const state = last ? `Publication job ${last.jobId} is still ${last.status}` : "The publication was not read";
        throw new NotraTimeoutError(`${state} after ${timeoutMs} ms`, { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
}
