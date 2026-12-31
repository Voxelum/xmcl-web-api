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
    assert.equal(b.requests, 3);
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
Deno.test("page winners survive global withdrawal and 304", async () => {
  const orig = fetch;
  const row = (tag_name: string, prerelease = false) => ({
    ...item,
    tag_name,
    prerelease,
    assets: ["a", "b"].map((name) => ({
      name,
      download_count: 42,
      browser_download_url:
        `https://github.com/voxelum/x-minecraft-launcher/releases/download/${tag_name}/${name}`,
    })),
  });
  let withdrawn = false;
  try {
    globalThis.fetch = async (url) => {
      const page = new URL(String(url)).searchParams.get("page");
      if (!page) return new Response("note");
      if (page === "2" && withdrawn) return new Response(null, { status: 304 });
      return Response.json(
        page === "1"
          ? [
            row(withdrawn ? "v1.0.0" : "v9.0.0"),
            ...Array(29).fill({ draft: true }),
          ]
          : [
            row("v2.0.0"),
            row("v4.0.0-beta.1"),
            row("v3.0.0"),
            row("v3.5.0", true),
          ],
        { headers: { etag: '"page"' } },
      );
    };
    const a = await collectLatest(undefined);
    assert.deepEqual(a.releases.map((r) => r.assets.length), [2, 0, 0, 0, 0]);
    assert(!JSON.stringify(a).includes("download_count"));
    assert.deepEqual(a.state.pages[1].items.map((r) => r.assets.length), [
      0,
      2,
      2,
      0,
    ]);
    withdrawn = true;
    const b = await collectLatest(a.state);
    assert.deepEqual(b.releases.map((r) => r.assets.length), [0, 0, 2, 2, 0]);
    assert.equal(b.releases[1].body, "body");
  } finally {
    globalThis.fetch = orig;
  }
});
Deno.test("304 refresh failures never extend note lifetime", async () => {
  const orig = fetch;
  let initial = true;
  try {
    globalThis.fetch = async (url) =>
      String(url).includes("raw.githubusercontent.com")
        ? new Response("hi", { status: initial ? 200 : 503 })
        : initial
        ? Response.json([item], { headers: { etag: '"x"' } })
        : new Response(null, { status: 304 });
    const a = await collectLatest(undefined);
    initial = false;
    a.state.checkedNotesAt = 1;
    const b = await collectLatest(a.state);
    assert.equal(b.requests, 3);
    assert.deepEqual(b.notes, a.notes);
    assert.deepEqual(b.state.fetchedAt, a.state.fetchedAt);
    b.state.fetchedAt!["zh:v1.0.0"] = 1;
    const c = await collectLatest(b.state);
    assert.deepEqual(c.notes, { "en:v1.0.0": "hi" });
  } finally {
    globalThis.fetch = orig;
  }
});

Deno.test("workerd-compatible redirect handling refuses redirects and reports only bounded diagnostics", async () => {
  const orig = fetch;
  const events: unknown[] = [];
  let calls = 0;
  try {
    globalThis.fetch = async (_url, init) => {
      calls++;
      assert.equal(init?.redirect, "manual");
      return new Response("private fixture", {
        status: 302,
        headers: { location: "https://example.invalid/" },
      });
    };
    await assert.rejects(
      () =>
        collectLatest(
          undefined,
          "fixture",
          (stage, status) => events.push([stage, status]),
        ),
      /redirect refused/,
    );
    assert.equal(calls, 1);
    assert.deepEqual(events, [["repo_fetch", undefined], ["repo_http", 302]]);
  } finally {
    globalThis.fetch = orig;
  }
});

Deno.test("repository contract pins JSON and version; denial shape and quota are safe finite labels", async () => {
  const original = fetch;
  try {
    for (
      const [body, shape, detail, remaining] of [
        [
          "Request forbidden by administrative rules. Please make sure your request has a User-Agent header.",
          "text",
          "user_agent",
          null,
        ],
        ["<html>blocked</html>", "html", "blocked", "123"],
        [
          JSON.stringify({ message: "Your account is suspended" }),
          "json_message",
          "account",
          "123",
        ],
        [
          JSON.stringify({ message: "API rate limit exceeded" }),
          "json_message",
          "rate_message",
          null,
        ],
        ["{}", "json", "none", null],
        ["{", "unreadable", "none", null],
        ["", "empty", "none", null],
      ] as const
    ) {
      globalThis.fetch = async (url, init) => {
        assert.equal(
          String(url),
          "https://api.github.com/repos/voxelum/x-minecraft-launcher",
        );
        const h = new Headers(init?.headers);
        assert.equal(h.get("accept"), "application/vnd.github+json");
        assert.equal(h.get("x-github-api-version"), "2022-11-28");
        assert.equal(h.get("user-agent"), "XMCL-Latest");
        const headers = new Headers({
          "x-github-request-id": "private-fixture",
        });
        if (remaining) headers.set("x-ratelimit-remaining", remaining);
        return new Response(body, { status: 403, headers });
      };
      await assert.rejects(() => collectLatest(undefined, "fixture"), {
        shape,
        detail,
        quotaState: remaining ? "positive" : "absent",
        retryAfterMs: 60000,
      });
    }
  } finally {
    globalThis.fetch = original;
  }
});
