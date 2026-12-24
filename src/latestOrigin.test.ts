import { collectLatest } from "./latestOrigin.ts";
import assert from "node:assert/strict";
const item = {
  draft: false,
  tag_name: "v1.0.0",
  body: "body",
  assets: [],
  prerelease: false,
};
Deno.test("page validators, translations and withdrawal", async () => {
  const orig = fetch;
  try {
    let phase = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("raw.githubusercontent.com")) {
        return new Response("---\ntitle: hi\n---\nhi");
      }
      const page = new URL(String(url)).searchParams.get("page");
      if (phase === 1) {
        assert.equal(
          new Headers(init?.headers).get("if-none-match"),
          `"${page}"`,
        );
        return new Response(null, { status: 304 });
      }
      return Response.json(
        phase === 2
          ? []
          : page === "1"
          ? [item, ...Array(29).fill({ draft: true, body: "secret" })]
          : [{ ...item, tag_name: "v0.9.0" }],
        { headers: { etag: `"${page}"` } },
      );
    };
    const a = await collectLatest(undefined);
    assert.equal(a.notes["zh:v1.0.0"], "hi");
    assert.equal(a.releases.length, 2);
    assert(!JSON.stringify(a).includes("secret"));
    phase++;
    const b = await collectLatest(JSON.parse(JSON.stringify(a.state)));
    assert.deepEqual(a.state, b.state);
    assert.equal(b.requests, 7);
    assert.equal(b.notModified, 3);
    phase++;
    const c = await collectLatest(b.state);
    assert.deepEqual(c.releases, []);
    assert.deepEqual(c.notes, {});
    assert(c.complete);
  } finally {
    globalThis.fetch = orig;
  }
});
Deno.test("reject private, invalid, throttled and orphan validators", async () => {
  const orig = fetch;
  try {
    for (
      const response of [
        Response.json({ private: true }),
        new Response(null, { status: 304 }),
        Response.json([item, item]),
        Response.json([{
          ...item,
          assets: [{
            name: "x",
            browser_download_url: "https://example.org/x",
          }],
        }]),
      ]
    ) {
      globalThis.fetch = async () => response;
      await assert.rejects(
        collectLatest(
          undefined,
          response.status === 200 &&
            !Array.isArray(await response.clone().json())
            ? "token"
            : undefined,
        ),
      );
    }
    globalThis.fetch = async () =>
      new Response(null, { status: 429, headers: { "Retry-After": "121" } });
    await assert.rejects(collectLatest(undefined), { retryAfterMs: 121000 });
  } finally {
    globalThis.fetch = orig;
  }
});

Deno.test("public repo case, exact asset and public notes only", async () => {
  const orig = fetch;
  try {
    let name = "App.zip";
    let leaked = false;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("raw.githubusercontent.com")) {
        leaked ||= new Headers(init?.headers).has("authorization");
        return new Response(null, { status: 404 });
      }
      if (!String(url).includes("/releases?")) {
        return Response.json({
          id: 1,
          full_name: "Voxelum/x-minecraft-launcher",
          private: false,
          visibility: "public",
        });
      }
      return Response.json([{
        ...item,
        assets: [{
          name,
          browser_download_url:
            "https://github.com/Voxelum/x-minecraft-launcher/releases/download/v1.0.0/App.zip",
        }],
      }]);
    };
    const result = await collectLatest(undefined, "token");
    assert.equal(result.releases[0].assets[0].name, name);
    assert(!leaked);
    name = "app.zip";
    await assert.rejects(collectLatest(undefined, "token"));
  } finally {
    globalThis.fetch = orig;
  }
});

Deno.test("probe full tail, follow changed 304 Link, reject publication and withdrawal during traversal", async () => {
  const orig = fetch;
  try {
    let heads = 0, phase = 0;
    const full = [
      { ...item, assets: [{ state: "starter" }] },
      ...Array(29).fill({ draft: true }),
    ];
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("raw.githubusercontent.com")) {
        return new Response(null, { status: 404 });
      }
      if (String(url).endsWith("page=2")) {
        return Response.json(
          phase === 1 ? [{ ...item, tag_name: "v0.9.0" }] : [],
        );
      }
      heads++;
      if (phase === 1) {
        return new Response(null, {
          status: 304,
          headers: { link: '<https://example.org>; rel="next"' },
        });
      }
      if (heads === 2) {
        assert.equal(
          new Headers(init?.headers).get("if-none-match"),
          '"first"',
        );
        if (phase === 2) return Response.json([]);
        if (phase === 3) {
          return Response.json([
            { ...item, tag_name: "v2.0.0" },
            ...full.slice(1),
          ]);
        }
      }
      return Response.json(full, {
        headers: { etag: '"first"', link: '<https://example.org>; rel="last"' },
      });
    };
    const a = await collectLatest(undefined);
    assert.equal(a.state.pages.length, 2);
    assert.deepEqual(a.releases[0].assets, []);
    phase = 1;
    const b = await collectLatest(a.state);
    assert.equal(b.releases.length, 2);
    for (phase = 2; phase <= 3; phase++) {
      heads = 0;
      await assert.rejects(collectLatest(b.state), /Invalid latest origin/);
    }
  } finally {
    globalThis.fetch = orig;
  }
});

Deno.test("pagination budget never publishes a partial window", async () => {
  const original = fetch;
  let calls = 0;
  try {
    globalThis.fetch = async () => {
      calls++;
      return Response.json(
        Array.from(
          { length: 30 },
          (_, i) => ({ ...item, tag_name: `v${calls}.${i}.0` }),
        ),
      );
    };
    await assert.rejects(() => collectLatest(undefined));
    assert.equal(calls, 30);
  } finally {
    globalThis.fetch = original;
  }
});
