import assert from "node:assert/strict";
import { Hono } from "hono";
import type { AppEnv } from "../types.ts";
import { MongoClient } from "mongodb";
import type { EventEmitter } from "node:events";
import os from "node:os";
import type { OpenTiming } from "../readStage.ts";
import { getCloudflareDb, workerDatabase } from "./runtime.ts";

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

Deno.test("Worker db_open isolates overlapping requests and removes only its own Mongo listeners", async () => {
  // Keep the real connector, driver construction and EventEmitter. Only replace
  // the I/O boundary, so missing timing propagation or wrong event names fail.
  const { connect, close } = MongoClient.prototype;
  const { now } = Date;
  const { warn } = console;
  let clock = 0;
  const logs: unknown[][] = [];
  const jobs: Promise<unknown>[] = [];
  const timings: (OpenTiming | undefined)[] = [];
  const failure = new Error("private failure");
  const payload = { address: "private host", reply: "private reply" };
  const app = new Hono<AppEnv>();
  app.use(workerDatabase((_, waitUntil, timing) => {
    timings.push(timing);
    return getCloudflareDb(
      {
        MONGO_CONNECION_STRING:
          "mongodb://fixture:fixture@example.invalid/test",
      },
      waitUntil,
      timing,
    );
  }));
  app.all("*", async (c) => {
    const pending = c.var.getDb();
    assert.equal(c.var.getDb(), pending);
    try {
      await pending;
      return c.text("ok");
    } catch (error) {
      assert.equal(error, failure);
      return c.text("unavailable", 503);
    }
  });
  const events = [
    "serverHeartbeatSucceeded",
    "serverHeartbeatFailed",
    "connectionPoolReady",
    "connectionCheckOutStarted",
    "connectionCheckOutFailed",
    "connectionCheckedOut",
    "connectionCreated",
    "connectionReady",
  ];
  const counts = (client: EventEmitter) =>
    events.map((name) => client.listenerCount(name));
  async function start(path: string, method = "GET") {
    const started = Promise.withResolvers<EventEmitter>();
    const gate = Promise.withResolvers<void>();
    MongoClient.prototype.connect = async function () {
      started.resolve(this);
      await gate.promise;
      return this;
    };
    const response = app.request(
      path,
      { method },
      {},
      {
        waitUntil(work: Promise<unknown>) {
          jobs.push(work);
        },
      } as unknown as Parameters<typeof app.request>[3],
    );
    return { client: await started.promise, response, gate };
  }

  // Driver handshake metadata normally asks Deno for system permissions.
  const release = os.release;
  os.release = () => "fixture";
  Date.now = () => clock;
  console.warn = (...args) => logs.push(args);
  MongoClient.prototype.close = async () => {};
  try {
    const balance = await start("/v1/billing/balance?ignored=private");
    assert.deepEqual(counts(balance.client), [1, 1, 1, 1, 1, 1, 1, 1]);
    clock = 10;
    balance.client.emit("serverHeartbeatSucceeded", payload);
    clock = 20;
    const services = await start("/v1/dedicated-rental/services");
    assert.deepEqual(counts(services.client), [1, 1, 1, 1, 1, 1, 1, 1]);
    assert.notEqual(timings[0], timings[1]);
    const unrelated = () => {};
    services.client.on("connectionReady", unrelated);
    clock = 30;
    services.client.emit("serverHeartbeatSucceeded", payload);
    services.client.emit("serverHeartbeatFailed", payload);
    services.client.emit("connectionPoolReady", payload);
    services.client.emit("connectionCheckOutStarted", payload);
    services.client.emit("connectionCheckOutFailed", payload);

    clock = 40;
    balance.client.emit("connectionCreated", payload);
    clock = 50;
    balance.client.emit("connectionCreated", payload);
    balance.client.emit("connectionReady", payload);
    balance.client.emit("connectionCheckedOut", payload);
    clock = 60;
    services.gate.reject(failure);
    assert.equal((await services.response).status, 503);
    assert.deepEqual(counts(services.client), [0, 0, 0, 0, 0, 0, 0, 1]);
    assert.deepEqual(services.client.listeners("connectionReady"), [unrelated]);
    services.client.emit("connectionReady", payload);
    services.client.emit("serverHeartbeatSucceeded", payload);
    assert.deepEqual(timings[1]?.snapshot(), {
      connectorMs: 0,
      driverMs: 0,
      connectStartMs: 0,
      heartbeatMs: 10,
      heartbeatFailedMs: 10,
      poolReadyMs: 10,
      checkoutStartMs: 10,
      checkoutFailedMs: 10,
      connectFailedMs: 40,
    });
    clock = 2000;
    balance.gate.resolve();
    assert.equal((await balance.response).status, 200);
    assert.deepEqual(counts(balance.client), [0, 0, 0, 0, 0, 0, 0, 0]);

    for (
      const [path, method] of [["/v1/billing/balance", "POST"], [
        "/other",
        "GET",
      ]]
    ) {
      const other = await start(path, method);
      assert.deepEqual(counts(other.client), [0, 0, 0, 0, 0, 0, 0, 0]);
      clock += 3000;
      other.gate.resolve();
      assert.equal((await other.response).status, 200);
    }
    await Promise.all(jobs);
    assert.deepEqual(timings.slice(2), [undefined, undefined]);
    const common = {
      stage: "db_open",
      connectorMs: 0,
      driverMs: 0,
      connectStartMs: 0,
    };
    assert.deepEqual(logs, [
      ["api_read_stage", {
        ...common,
        endpoint: "services",
        failed: true,
        failure: "other",
        elapsedMs: 40,
        heartbeatMs: 10,
        heartbeatFailedMs: 10,
        poolReadyMs: 10,
        checkoutStartMs: 10,
        checkoutFailedMs: 10,
        connectFailedMs: 40,
      }],
      ["api_read_stage", {
        ...common,
        endpoint: "balance",
        failed: false,
        elapsedMs: 2000,
        heartbeatMs: 10,
        createdMs: 40,
        readyMs: 50,
        checkedOutMs: 50,
        connectedMs: 2000,
      }],
    ]);
  } finally {
    MongoClient.prototype.connect = connect;
    MongoClient.prototype.close = close;
    os.release = release;
    Date.now = now;
    console.warn = warn;
  }
});
