// Single-host rehearsal only. No Worker registration. Never expose this in-memory
// lease registry across isolates. Only the host receives a D1 binding/source fetcher.
import type { D1Database } from "../src/cloudflare/types.ts";
import { D1TranslationStore } from "../src/translationD1Store.ts";
import type { TranslationRecord } from "../src/translationStore.ts";
import { fetchTranslationSource } from "../src/translationScheduling.ts";
import { getHasher } from "../src/hasher.ts";

const key = {
  type: "modrinth",
  projectId: "fixture",
  locale: "zh-CN",
} as const;
const reply = (status: number, data?: unknown) =>
  new Response(data === undefined ? null : JSON.stringify(data), {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json",
    },
  });
const after = (seconds: number) => new Date(Date.now() + seconds * 1000);

export function simulationHost(
  db: D1Database,
  sourceFetch: typeof fetch,
  secret: string,
) {
  const store = new D1TranslationStore(db, true);
  let enabled = false;
  let busy = false;
  let active:
    | { record: TranslationRecord; source: string; ticket: string }
    | undefined;
  const source = async () => {
    const { body } = await fetchTranslationSource(key, undefined, sourceFetch);
    if (!body.trim() || body.length > 4096) throw new Error("invalid fixture");
    return body;
  };
  async function claim() {
    const candidate = await store.get(key);
    if (
      !candidate || candidate.edgeSyncPending ||
      Date.parse(candidate.nextProcessAt) > Date.now()
    ) return reply(204);
    const record = await store.claim(
      candidate,
      crypto.randomUUID(),
      after(120),
    );
    if (!record) return reply(204);
    active = undefined;
    try {
      const text = await source();
      if (record.content && record.sourceHash === (await getHasher())(text)) {
        await store.complete(record, after(21600));
        return reply(204);
      }
      const ticket = crypto.randomUUID();
      active = { record, source: text, ticket };
      return reply(200, { ticket, source: text, locale: key.locale });
    } catch {
      await store.fail(record, "source_unavailable", after(900));
      return reply(503);
    }
  }
  async function finish(request: Request) {
    if (!active) return reply(409);
    const raw = await request.text();
    if (raw.length > 16384) return reply(413);
    const data = JSON.parse(raw);
    if (data?.ticket !== active.ticket) return reply(409);
    const { record, source: text } = active;
    active = undefined;
    const content = data.translation;
    if (
      typeof content !== "string" || !content.trim() || content.length > 8192 ||
      Object.keys(data).length !== 2
    ) {
      await store.fail(record, "invalid_translation", after(900));
      return reply(422);
    }
    let fresh: string;
    try {
      fresh = await source();
    } catch {
      await store.fail(record, "source_unavailable", after(900));
      return reply(503);
    }
    if (fresh !== text) {
      await store.fail(record, "source_changed", after(900));
      return reply(409);
    }
    await store.putTranslation(record, {
      content,
      contentType: "text/markdown",
      sourceHash: (await getHasher())(fresh),
      nextProcessAt: after(21600),
    });
    return reply(200);
  }
  return {
    // Only the host can switch modes. Drain running requests before switching.
    // Abandoned leases remain unavailable to the original sweep until expiry.
    switchMode(shadow: boolean) {
      if (busy || (shadow && !/^[a-zA-Z0-9_-]{32,128}$/.test(secret))) {
        return false;
      }
      enabled = shadow;
      active = undefined;
      return true;
    },
    async scheduled(original: () => Promise<void>) {
      if (enabled || busy) return false;
      busy = true;
      try {
        await original();
        return true;
      } finally {
        busy = false;
      }
    },
    async handle(request: Request) {
      const path = new URL(request.url).pathname;
      if (!enabled || !["/claim", "/finish"].includes(path)) return reply(404);
      if (request.method !== "POST") return reply(405);
      if (request.headers.get("authorization") !== `Bearer ${secret}`) {
        return reply(401);
      }
      if (busy) return reply(409);
      busy = true;
      try {
        return path === "/claim"
          ? request.body ? reply(400) : await claim()
          : await finish(request);
      } catch (error) {
        return reply(error instanceof SyntaxError ? 400 : 409);
      } finally {
        busy = false;
      }
    },
  };
}

// One invocation per simulated timer event. Only text and locale reach the model.
export async function tick(
  send: (request: Request) => Promise<Response>,
  secret: string,
  translate: (text: string, locale: string) => Promise<string>,
) {
  const post = (path: string, body?: string) =>
    send(
      new Request("https://simulation.invalid/" + path, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body,
      }),
    );
  const claim = await post("claim");
  if (claim.status !== 200) return claim.status;
  const { ticket, source, locale } = await claim.json();
  let translation: string;
  try {
    translation = await translate(source, locale);
  } catch {
    translation = "";
  }
  return (await post("finish", JSON.stringify({ ticket, translation }))).status;
}
