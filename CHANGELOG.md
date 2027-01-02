# Changelog

## 2.8.0

- Synced with the latest Notra API spec.

## 2.7.0

- Synced with the latest Notra API spec.
- Pins the latest notra.js builds, with their integrity hashes.
- **`trackMcpHttp()`** from `@usenotra/sdk/mcp` adds MCP analytics to frameworks that create their own servers and transports, such as mcp-use. Register it with `server.use(trackMcpHttp({ token }))`. It records requests like `trackMcpTransport` and accepts the same options except `contextParameters` and `identify`.

## 2.6.0

- Pins the latest notra.js builds, with their integrity hashes.
- **Writes send an `Idempotency-Key`** that all attempts of the call share, so `POST` and `PATCH` requests are now also retried after a network failure or timeout without running twice. Such a call can take up to `maxRetries` more attempts before it throws. Server errors are still not retried for them. Your own `Idempotency-Key` header takes precedence. Streamed writes and the public feedback URL send none.
- **`notra.exportGeoChecks()` and `notra.exportGeoCitations()`** yield every stored GEO answer, or every URL those answers cited, following `nextCursor` page by page, with the `since`, `until`, `updatedSince`, `engine` and `promptId` filters. `geo.listGeoChecks()` and `geo.listGeoCitations()` read one page.
- The generator calls an operation that can also answer in JSON, like the GEO exports with their CSV and NDJSON variants, as JSON.
- Synced with the latest Notra API spec: 308 methods, up from 243.
- **New groups**: `notra.members` (`listMembers`, `listInvitations`) and `notra.alerts` (`listAlerts`, `listAlertDestinations`, `createAlert`, `updateAlert`, `deleteAlert`).
- **GEO**: products (`listGeoProducts`, `createGeoProduct`, `updateGeoProduct`, `deleteGeoProduct`), `listGeoLanguages`, prompt translations (`listGeoPromptTranslations`, `selectGeoPromptTranslation`, `updateGeoPromptTranslation`, `resetGeoPromptTranslation`, `translateGeoPrompts`), Search Console and Bing Webmaster actions (`selectGeoSearchConsoleProperty`, `setGeoSearchConsoleData`, `syncGeoSearchConsole`, `disconnectGeoSearchConsole`, `listGeoBingWebmasterSites`, `selectGeoBingWebmasterSite`, `syncGeoBingWebmaster`, `disconnectGeoBingWebmaster`), `setGeoCompetitorIgnored` and `listCitedPlatforms`.
- **Events**: `listEventTypes`, `subscribeEvents` and `unsubscribeEvents`. **Sites**: `updateSiteSettings`.
- **Why a prompt was lost**: prompt-result summaries, detail, the prompt-results list and prompt history type `recommended` (the brands the answer picked), `lossReason` and `downside`; detail and the list add `surfaces`. The visibility overview types `recommended` and `recommendationRate` per engine and the timeseries `recommended` per day.

## 2.5.0

- Synced with the latest Notra API spec.
- **Posts**: List, get, create and update responses include `publishedAt`, the ISO 8601 timestamp when the post was first published in Notra, or `null` for drafts.
- **`@usenotra/sdk/sites`**: `NotraSiteContent` reads a headless Notra Site's content API (`/_notra/api/v1`) with a publishable `npk_` key: `site()`, `entries()`, `allEntries()`, `entry()`, `tags()`, `authors()` and `sitemap()`, with typed entries, SEO and pagination, and `NotraContentError` for the API's error codes (usenotra/notra headless Sites).
- **`@usenotra/sdk/sites`**: `SiteContentErrorCode` includes `payment_required`, which the content API answers (402) when the site's workspace is on the Free plan.
- **`@usenotra/sdk/sites`**: `NotraSiteContent` says "key is missing" when the key is empty or undefined, for example an unset `NOTRA_CONTENT_KEY`, instead of failing on `startsWith`.
- **`@usenotra/sdk/sites`**: `etags: true` keeps the last response of up to 100 URLs and revalidates with `If-None-Match`, so unchanged content is a body-less `304`.
- **`@usenotra/sdk/sites`**: `entry()` returns `null` for an empty slug or one with `.` or `..` segments instead of requesting another route. A `2xx` that isn't the API's JSON, like a frontend's HTML fallback, throws `NotraContentError`. Headers in `init` can't duplicate `Authorization` or `Accept`, and `allEntries()` stops when a page doesn't advance. `SiteContentErrorCode` adds `site_unavailable` (410, suspended or archived).
- **`@usenotra/sdk/sites`**: `entryAt(area, path)` reads the entry at a URL path below the section, like a catch-all route's segments, including translations below their language (`["de", "2026", "launch"]`), and returns `null` for paths that can't be an entry.
- **`@usenotra/sdk/sites`**: `verifyWebhook(request, secret)` checks a Notra webhook's signature and timestamp with Web Crypto and returns the typed event (`SiteContentPublishedEvent` for `site.content.published`, the API's `NotraEvent` for the rest), or `null`. It checks freshness, not replays: skip event `id`s you've handled when acting twice would hurt.
- **`@usenotra/sdk/sites`**: `entryMetadata(entry)` maps an entry's SEO onto Next.js-style page metadata, and `entryJsonLd(entry)` serializes its schema.org data safely for a script element.
- **`@usenotra/sdk/sites`**: `key` accepts `undefined`, so `process.env.NOTRA_CONTENT_KEY` needs no `!`, and `init` types Next.js's `next: { revalidate, tags }`, so it needs no cast. Every route checks its response shape, so a frontend's JSON fallback throws `NotraContentError` instead of resolving.
- **`@usenotra/sdk/sites`**: `createSiteAgentProxy({ site })` serves what AI agents get from a hosted site on a headless frontend, in any middleware that takes a `Request`: each section's `llms.txt`, `llms-full.txt` and agent search, `<page>.md`, and Markdown for `Accept: text/markdown` or a known AI user agent. It forwards no cookies or `Authorization`, keeps redirects on your host and lets your frontend answer when Notra can't. It only passes on Markdown, plain text and redirects, never one of Notra's HTML pages.

## 2.3.0

- Synced with the latest Notra API spec.
- Pins the latest notra.js builds, with their integrity hashes.

## 2.2.0

- **Publishing a post to a Site is a job now** (usenotra/notra#3755). `sites.publishPostToSite()` answers `202` with the job (`jobId`, `status`, `error`) instead of `200` with the pull request. `operation`, `branchName`, `path`, `pullRequestNumber` and `pullRequestUrl` are `null` until the job has them, so `PublishPostToSiteResult` types them as nullable. This breaks code that read the pull request from the publish call, on every SDK version: once the API is deployed, 2.1.0 gets the job too, while its types still promise the pull request. Upgrade and wait for the job:

  ```ts
  await notra.sites.publishPostToSite({ siteId, body: { postId } });
  const publication = await notra.waitForSitePublication({ siteId, postId });
  if (publication.status === "failed") throw new Error(publication.error ?? "Publishing failed");
  ```

- **`sites.getSitePublication()`** reads the latest publication job of a post on a Site (`GET /v1/sites/{siteId}/publications/{postId}`).
- **`notra.waitForSitePublication(params, { timeoutMs, intervalMs, signal, headers })`** polls it until the job succeeded or failed, and throws `NotraTimeoutError` once `timeoutMs` (5 minutes by default) has passed, even during a read.
- `content.getPost()` and `content.updatePost()` return `githubSync`, the background sync of the post's edits to its linked pull request.
- Synced with the latest Notra API spec: 67 more methods, 224 in total, including `notra.autopilot`, `notra.autopilotOutreach`, `notra.events`, post comments, GEO hand-offs, Shelf Space, shopping and search console reports.

## 2.1.0

- **MCP sessions on stateless servers.** A server that builds a fresh transport per request, or answers 2026-07-28 clients, no longer reports every request as its own session without a client. Requests from the same caller (identified user, credential and user agent) share a session until 30 idle minutes pass, and keep the client, server and protocol version from `initialize` or the request's `_meta`.
- **`trackMcpServer(server, options)`** tracks every transport a server connects, for `createMcpHandler` in MCP SDK 2.x and per-request routes where you never hold the transport.
- **Agent intent on by default.** `contextParameters` now defaults to `true`: every tool lists a required `_intent` and an optional `_model`, both stripped before your handler runs. Set it to `false` to keep tool schemas unchanged. A tool that declares either parameter itself keeps it, even when it is called before the process has listed its tools.
- **Intents lose personal data** before they are sent: email addresses, IP addresses, card numbers, US social security numbers and phone numbers become `[redacted]`, and the parameter asks agents to describe people generically.

## 2.0.1

- **20 more AI agent signatures**, matching what Mintlify's open user-agent classification catches: Codex CLI, Google NotebookLM, Grok DeepSearch, Qwen-User, WarpBot, Amazon Bedrock AgentCore Browser, MistralAI-Index, Ref, and AI data crawlers from Baidu, Alibaba, ByteDance, CMU, NICT and others.

## 2.0.0

One SDK for everything Notra. See [MIGRATION.md](MIGRATION.md).

- **New API client**, built on the OpenAPI spec without a code generator runtime: no dependencies, about 8 KB gzipped instead of 37 KB, and every method still has its 1.x name and parameters.
- **Every endpoint:** 157 methods, including the new `notra.webhooks` and `notra.sites` groups.
- **Real streaming** for chats and agent sessions with `NotraStream`, instead of reading the whole stream into a string.
- **Workspaces and sandbox** as options: `organization` and `environment: "sandbox"`.
- **Clearer errors:** `NotraAPIError` with `status`, `code`, `recovery` and `requestId`; `NotraRateLimitError`, `NotraConnectionError` and `NotraTimeoutError`.
- **Safe retries:** `POST` requests are only retried after a 429, never after a network failure or a 5xx; `Retry-After` and the rate limit window set the wait.
- **`@usenotra/geo` moved in** under the same subpaths: `@usenotra/sdk/next`, `/nuxt`, `/astro`, `/sveltekit`, `/tanstack`, `/react-router`, `/netlify`, `/mcp`, `/feedback`, `/markdown`, `/html`, `/classify`, `/signatures` and `/geo`.
- **Web analytics:** `<NotraAnalytics />` from `@usenotra/sdk/react` and `notraScriptTag()` from `@usenotra/sdk/script` load notra.js pinned with its Subresource Integrity hash.
- **Tracking fixes** over `@usenotra/geo` 0.8.1: a malformed `x-forwarded-proto` can no longer fail a Nuxt request; links like `/\evil.com` count as another host and get no journey id; with `tagLinks`, the internal fetch is no longer tracked as a second visit and a page that can't be tagged is answered as fetched instead of running the route twice; Netlify sends nothing without a token; `close()` and `flushMcpEvents()` wait for a flush that's already sending; `llms.txt` is tracked under asset prefixes too.
- **Link tagging:** Markdown keeps escaped brackets, links with parentheses, multi-backtick code spans and unclosed fences intact; HTML finds the real `href` among other attributes, leaves `<script>`, `<style>`, `<textarea>` and comments alone, and keeps whitespace around the URL. In HTML mode only `text/markdown` bodies are rewritten as Markdown, never `text/plain`.
- **`tagLinks` loop guard** is derived from the token, so visitors can't send it to hide from analytics.
- **Agent feedback** records its channel: `mcp` from the MCP tool, `sdk` from `submitFeedback()`.
- **Node.js 20 or newer**, as Node.js 18 has reached its end of life.
- **Releases** are published from GitHub Actions with npm trusted publishing and provenance.
