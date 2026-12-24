const maxBytes = 1024 * 1024;
const actions = new Set([
  "published",
  "unpublished",
  "created",
  "edited",
  "deleted",
  "prereleased",
  "released",
]);

function empty(status: number) {
  return new Response(null, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function latestWebhook(
  request: Request,
  secret: string | undefined,
  trigger: (delivery: string) => Promise<Response>,
): Promise<Response> {
  if (request.method !== "POST") return empty(405);
  if (!secret?.trim()) return empty(503);
  const signature = request.headers.get("X-Hub-Signature-256") ?? "";
  if (!/^sha256=[0-9a-f]{64}$/.test(signature)) return empty(401);
  if (Number(request.headers.get("Content-Length")) > maxBytes) {
    return empty(413);
  }
  if (!request.body) return empty(400);

  const buffer = new Uint8Array(maxBytes);
  let size = 0;
  try {
    const reader = request.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > maxBytes) {
        void reader.cancel().catch(() => {});
        return empty(413);
      }
      buffer.set(value, size);
      size += value.length;
    }
  } catch {
    return empty(400);
  }

  const body = buffer.subarray(0, size);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const mac = Uint8Array.from(
    signature.slice(7).match(/../g)!,
    (pair) => parseInt(pair, 16),
  );
  if (!await crypto.subtle.verify("HMAC", key, mac, body)) return empty(401);

  let payload;
  try {
    payload = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(body),
    );
  } catch {
    return empty(400);
  }
  const repo = payload?.repository?.full_name;
  if (
    typeof repo !== "string" || !/^voxelum\/x-minecraft-launcher$/i.test(repo)
  ) return empty(403);
  // GitHub signs only the body. Require a release object as well as the event header.
  if (
    request.headers.get("X-GitHub-Event") !== "release" ||
    !actions.has(payload.action)
  ) {
    return empty(204);
  }
  if (
    !payload.release || typeof payload.release !== "object" ||
    Array.isArray(payload.release)
  ) {
    return empty(400);
  }
  const digest = await crypto.subtle.digest("SHA-256", body);
  const delivery = Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  try {
    return empty((await trigger(delivery)).status);
  } catch {
    return empty(503);
  }
}
