import assert from "node:assert/strict";
import worker from "./worker.ts";

Deno.test("Latest uses the existing scheduled event, independent failure, and private trigger path", async () => {
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => tasks.push(p),
    passThroughOnException() {},
    props: {},
  };
  let enqueued = 0;
  const env = {
    XMCL_DEPLOYMENT_ENVIRONMENT: "staging",
    MONGODB_NAME: "local_staging",
    LATEST_MODE: "warm",
    LATEST_KV: {},
    LATEST_SYNC: {
      idFromName: (name: string) => name,
      get: (key: string) => ({
        async fetch(request: Request) {
          if (
            key === "latest:v2:staging" && await request.text() === "cron"
          ) enqueued++;
          throw new Error("offline");
        },
      }),
    },
  };
  const tick = async (mode: string) => {
    worker.scheduled({ scheduledTime: Date.now(), cron: "*/5 * * * *" }, {
      ...env,
      LATEST_MODE: mode,
    }, ctx);
    while (tasks.length) await Promise.all(tasks.splice(0));
  };
  await tick("");
  assert.equal(enqueued, 0);
  await tick("warm");
  assert.equal(enqueued, 1);
  const req = () =>
    new Request("https://api-staging.xmcl.app/hooks/github/latest", {
      method: "POST",
      body: "{}",
    });
  assert.equal((await worker.fetch(req(), env, ctx)).status, 503);
  assert.equal(
    (await worker.fetch(
      req(),
      { ...env, LATEST_WEBHOOK_SECRET: "fixture" },
      ctx,
    )).status,
    401,
  );
  assert.equal(enqueued, 1);
});
