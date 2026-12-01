// fetch with retries for the sync scripts: a dropped connection or a 5xx from
// the API or the script host shouldn't fail the daily sync. The body is read
// inside the retry, so a connection that drops mid-download is retried too.
const ATTEMPTS = 4;

export async function fetchWithRetry(url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, init);
      if (response.status < 500 || attempt === ATTEMPTS) {
        const { status, statusText, headers } = response;
        return new Response(await response.arrayBuffer(), { status, statusText, headers });
      }
      console.warn(`${url}: HTTP ${response.status}, retrying (${attempt}/${ATTEMPTS - 1})`);
    } catch (error) {
      if (attempt === ATTEMPTS) {
        throw error;
      }
      console.warn(`${url}: ${error instanceof Error ? error.message : String(error)}, retrying (${attempt}/${ATTEMPTS - 1})`);
    }
    await Bun.sleep(1000 * 2 ** (attempt - 1));
  }
}
