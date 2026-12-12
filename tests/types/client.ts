// Type tests: compiled by `bun run check-types`, never run.
import {
  Notra,
  type CreatePostParams,
  type GetSitePublicationResult,
  type GeoProject,
  type ListProjectsResult,
  type NotraChatChunk,
  type NotraStream,
  type PublishPostToSiteResult,
} from "../../src/index.js";

const notra = new Notra();

export async function usage(): Promise<void> {
  // No parameters at all.
  const projects: ListProjectsResult = await notra.geo.listProjects();
  const first: GeoProject | undefined = projects.projects[0];
  void first;

  // Optional query parameters may be left out.
  await notra.content.listPosts();
  await notra.content.listPosts({ limit: 10, sort: "asc" });

  // @ts-expect-error path parameters are required
  await notra.content.getPost();
  // @ts-expect-error unknown parameters are rejected
  await notra.content.getPost({ postId: "p", nope: true });
  // @ts-expect-error enums are checked
  await notra.content.listPosts({ sort: "sideways" });

  // The body goes under `body`.
  const body: CreatePostParams["body"] = { title: "Hello", contentType: "changelog" };
  await notra.content.createPost({ body });
  // @ts-expect-error required body fields are checked
  await notra.content.createPost({ body: { title: "Hello" } });
  // @ts-expect-error a required body can't be left out
  await notra.content.createPost({});

  // Streaming endpoints resolve to a typed stream.
  const stream: NotraStream<NotraChatChunk> = await notra.chats.createChat({ body: { message: "Hi" } });
  for await (const chunk of stream) {
    const type: string = chunk.type;
    const delta: string | undefined = chunk.delta;
    void type;
    void delta;
  }

  // A Site publication is a job; its pull request is null until the job has one.
  const job: PublishPostToSiteResult = await notra.sites.publishPostToSite({ siteId: "site_1", body: { postId: "post_1" } });
  const status: "queued" | "running" | "succeeded" | "failed" | null = job.status;
  const publication: GetSitePublicationResult = await notra.waitForSitePublication({ siteId: "site_1", postId: "post_1" }, { timeoutMs: 60_000 });
  const pullRequest: number | null = publication.pullRequestNumber;
  // @ts-expect-error the pull request can be null
  const number: number = publication.pullRequestNumber;
  void status;
  void pullRequest;
  void number;

  // Per-request options.
  await notra.geo.listProjects({ signal: AbortSignal.timeout(1000), maxRetries: 0 });
}
