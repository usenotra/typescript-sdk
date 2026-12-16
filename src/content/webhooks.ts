import type { NotraWebhookEvent } from "./types.js";

const TOLERANCE_SECONDS = 5 * 60;
const SECRET_BYTES = 32;

function decodeBase64(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * Reads a Notra webhook request and checks its signature, so you only act on
 * what Notra sent. Returns the event, or `null` when the signature or secret
 * doesn't check out or the delivery is more than five minutes old; answer those
 * with a `401`. Pass the signing secret Notra showed when you added the
 * endpoint (`whsec_...`).
 *
 * It doesn't remember deliveries, so a copy of one is accepted again within
 * those five minutes, as are Notra's own retries. Revalidating is safe to
 * repeat; if your handler isn't, skip event `id`s you've already handled.
 *
 * It reads the request body, so don't read it before.
 */
export async function verifyWebhook(request: Request, secret: string | undefined): Promise<NotraWebhookEvent | null> {
  const body = await request.text();
  const header = (name: string) => request.headers.get(`x-notra-${name}`) ?? "";
  const timestamp = header("timestamp");
  const signature = header("signature");
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS || !signature.startsWith("v1,")) {
    return null;
  }
  const raw = decodeBase64((secret ?? "").replace(/^whsec_/, ""));
  const signed = decodeBase64(signature.slice(3));
  // An unset or mistyped secret would otherwise sign with a key anyone can guess.
  if (raw?.length !== SECRET_BYTES || !signed) {
    return null;
  }
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const message = new TextEncoder().encode(`${header("event-id")}.${header("delivery-id")}.${timestamp}.${body}`);
  if (!(await crypto.subtle.verify("HMAC", key, signed, message))) {
    return null;
  }
  try {
    return JSON.parse(body) as NotraWebhookEvent;
  } catch {
    return null;
  }
}
