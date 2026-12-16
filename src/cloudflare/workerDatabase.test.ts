import assert from "node:assert/strict";
import { Hono } from "hono";
import type { AppEnv } from "../types.ts";
import { workerDatabase } from "./runtime.ts";

Deno.test("Worker releases each request client only after settlement", async () => {
  const app = new Hono<AppEnv>();
  const jobs: Promise<unknown>[] = [];
  const gate = Promise.withResolvers<void>();
  let opened = 0, closed = 0;
  app.use(workerDatabase(async () => {
    opened++;
    return {
      collection() {
        throw Error();
      },
      async close() {
        closed++;
      },
    };
  }));
  app.get("/", async (c) => {
    await Promise.all([c.var.getDb(), c.var.getDb()]);
    c.var.waitUntil!(gate.promise);
    return c.text("ok");
  });
  for (let i = 0; i < 2; i++) {
    const response = await app.request(
      "/",
      {},
      {},
      {
        waitUntil(work: Promise<unknown>) {
          jobs.push(work);
        },
      } as unknown as Parameters<typeof app.request>[3],
    );
    assert.equal(response.status, 200);
  }
  assert.equal(opened, 2);
  assert.equal(closed, 0);
  gate.resolve();
  await Promise.all(jobs);
  assert.equal(closed, 2);
});

import { connectClient } from "../db_npm.ts";
for (const success of [true, false]) {
  Deno.test(`Worker tracks cleanup after timed out handshake: late success=${success}`, async () => {
    const app = new Hono<AppEnv>();
    const jobs: Promise<unknown>[] = [];
    const pending = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    let closed = 0;
    app.use(workerDatabase(async (_, waitUntil) => {
      await connectClient(
        {
          connect: () => pending.promise,
          close() {
            closed++;
            return closing.promise;
          },
        },
        waitUntil,
        1,
      );
      throw Error("unexpected success");
    }));
    app.get("/", async (c) => {
      await assert.rejects(c.var.getDb(), /timed out/);
      return c.text("timeout", 503);
    });
    const response = await app.request(
      "/",
      {},
      {},
      {
        waitUntil(work: Promise<unknown>) {
          jobs.push(work);
        },
      } as unknown as Parameters<typeof app.request>[3],
    );
    assert.equal(response.status, 503);
    assert.equal(closed, 0);
    let done = false;
    const all = Promise.all(jobs).then(() => done = true);
    if (success) pending.resolve();
    else pending.reject(Error("late failure"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(closed, 1);
    assert.equal(done, false);
    closing.resolve();
    await all;
  });
}

import { withScheduledDb } from "./runtime.ts";
for (const fail of [false, true]) {
  Deno.test(`scheduled DB closes after work: failure=${fail}`, async () => {
    const events: string[] = [];
    const task = withScheduledDb({
      collection() {
        throw Error();
      },
      async close() {
        await Promise.resolve();
        events.push("close");
      },
    }, async () => {
      await Promise.resolve();
      events.push("work");
      if (fail) throw Error("scheduled failure");
    });
    if (fail) await assert.rejects(task, /scheduled failure/);
    else await task;
    assert.deepEqual(events, ["work", "close"]);
  });
}
