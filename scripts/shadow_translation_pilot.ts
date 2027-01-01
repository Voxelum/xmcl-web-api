// Offline rehearsal only. No remote D1 credentials, Worker routes or live source fetches.
import { openTranslationTestDb } from "../tests/support/translationSqlite.ts";
import { D1TranslationStore } from "../src/translationD1Store.ts";
import { runTranslationScheduledSweep } from "../src/translationScheduling.ts";
import type { AppConfig } from "../src/config.ts";

export async function rehearse(
  enabled = false,
  modelFetch?: typeof fetch,
  shadowReply?: unknown,
) {
  if (!enabled) return;
  const { db, close } = openTranslationTestDb();
  try {
    const store = new D1TranslationStore(db, true);
    const key = {
      locale: "zh-CN",
      type: "modrinth",
      projectId: "fixture",
    } as const;
    await store.recordAccess(key, new Date(0));
    const result = await runTranslationScheduledSweep(store, {
      AGNES_API_KEYS: '["unused"]',
      TRANSLATION_SCHEDULED_BATCH_LIMIT: "1",
    } as AppConfig, {
      fetcher: async () => Response.json({ body: "A blue flower." }),
      translateSource: async (locale, source) => {
        try {
          if (!modelFetch) {
            if (
              typeof shadowReply !== "string" || !shadowReply.trim() ||
              shadowReply.length > 512
            ) throw new Error();
            return shadowReply.trim();
          }
          const response = await modelFetch(
            "http://127.0.0.1:11434/api/generate",
            {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(30000),
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                model: "qwen2.5:7b",
                stream: false,
                options: { num_predict: 128 },
                prompt:
                  `Translate into ${locale}. Return translation only.\n${source}`,
              }),
            },
          );
          if (!response.ok) throw new Error();
          const data = await response.json();
          if (
            data.done !== true || data.done_reason !== "stop" ||
            typeof data.response !== "string" || !data.response.trim() ||
            data.response.length > 512
          ) throw new Error();
          return data.response.trim();
        } catch {
          throw new Error("local model unavailable or invalid");
        }
      },
    });
    return { result, row: await store.get(key) };
  } finally {
    close();
  }
}
if (import.meta.main) {
  // Shadow may translate only the fixed synthetic sentence above and pass its
  // answer as JSON on stdin. No login credentials or provider SDK are needed.
  const run = Deno.args[0] === "--shadow-fixture"
    ? await rehearse(
      true,
      undefined,
      JSON.parse(await new Response(Deno.stdin.readable).text()).translation,
    )
    : await rehearse(Deno.args[0] === "--loopback-fixture", fetch);
  console.log(run?.result ?? "disabled");
  if (run && run.result.translated !== 1) Deno.exitCode = 1;
}
