import assert from "node:assert/strict";
import { CloudflareDnsClient } from "./cloudflareDns.ts";

interface RecordedRequest {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
}

Deno.test("CloudflareDnsClient upserts (POST create then PUT update) with proxied=false and ttl=60", async () => {
  const calls: RecordedRequest[] = [];
  const records = new Map<
    string,
    { id: string; type: string; name: string; content: string; ttl: number; proxied: boolean }
  >();
  let nextId = 1;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const body = rawBody ? JSON.parse(rawBody) : undefined;
    calls.push({ method, url, auth: headers.get("authorization"), body });

    const parsed = new URL(url);
    if (method === "GET") {
      const name = parsed.searchParams.get("name");
      const matches = [...records.values()].filter((r) => r.name === name);
      return new Response(JSON.stringify({ success: true, result: matches }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (method === "POST") {
      const id = `rec_${nextId++}`;
      const rec = { id, ...body };
      records.set(id, rec);
      return new Response(JSON.stringify({ success: true, result: rec }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (method === "PUT") {
      const id = parsed.pathname.split("/").pop()!;
      const rec = { id, ...body };
      records.set(id, rec);
      return new Response(JSON.stringify({ success: true, result: rec }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (method === "DELETE") {
      const id = parsed.pathname.split("/").pop()!;
      records.delete(id);
      return new Response(JSON.stringify({ success: true, result: { id } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("unexpected", { status: 500 });
  };

  const client = new CloudflareDnsClient({
    apiToken: "cf-secret-token",
    zoneId: "zone-123",
    fetchImpl: mockFetch,
  });

  // 1. First upsert creates via POST with proxied: false, ttl: 60
  await client.upsertARecord("my-smp.play-staging.xmcl.app", "1.2.3.4");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].auth, "Bearer cf-secret-token");
  assert.equal(calls[1].method, "POST");
  assert.deepEqual(calls[1].body, {
    type: "A",
    name: "my-smp.play-staging.xmcl.app",
    content: "1.2.3.4",
    ttl: 60,
    proxied: false,
  });

  // 2. Second upsert updates existing record via PUT with proxied: false, ttl: 60
  await client.upsertARecord("my-smp.play-staging.xmcl.app", "5.6.7.8");
  assert.equal(calls.length, 4);
  assert.equal(calls[2].method, "GET");
  assert.equal(calls[3].method, "PUT");
  assert.equal(
    calls[3].url,
    "https://api.cloudflare.com/client/v4/zones/zone-123/dns_records/rec_1",
  );
  assert.deepEqual(calls[3].body, {
    type: "A",
    name: "my-smp.play-staging.xmcl.app",
    content: "5.6.7.8",
    ttl: 60,
    proxied: false,
  });

  // 3. Delete removes existing A record, and a second delete is an idempotent no-op
  await client.deleteARecord("my-smp.play-staging.xmcl.app");
  assert.equal(calls.length, 6);
  assert.equal(calls[5].method, "DELETE");
  assert.equal(records.size, 0);

  await client.deleteARecord("my-smp.play-staging.xmcl.app");
  assert.equal(calls.length, 7);
  assert.equal(calls[6].method, "GET");
});

Deno.test("CloudflareDnsClient throws on Cloudflare API failure", async () => {
  const client = new CloudflareDnsClient({
    apiToken: "bad-token",
    zoneId: "zone-123",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10000, message: "Authentication error" }],
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      ),
  });

  await assert.rejects(
    () => client.upsertARecord("foo.play-staging.xmcl.app", "1.2.3.4"),
    /Authentication error/,
  );
});

Deno.test("CloudflareDnsClient invokes fetchImpl without binding `this` to the client instance", async () => {
  const seenThis: unknown[] = [];
  const strictFetch = function (this: unknown) {
    seenThis.push(this);
    if (this !== undefined && this !== globalThis) {
      throw new TypeError("Illegal invocation: incorrect `this` reference");
    }
    return Promise.resolve(
      new Response(JSON.stringify({ success: true, result: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  } as unknown as typeof fetch;

  const client = new CloudflareDnsClient({
    apiToken: "tok",
    zoneId: "zone-123",
    fetchImpl: strictFetch,
  });

  await client.upsertARecord("bind-test.play-staging.xmcl.app", "1.2.3.4");
  assert.equal(seenThis.length, 2);
});

