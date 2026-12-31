import {
  githubUpstream,
  GitHubUpstreamClient,
  GitHubUpstreamError,
} from "./githubUpstream.ts";
import { getLatest } from "./latest.ts";
import { gte, lt } from "semver";

Deno.test("latest failures preserve rejection and log only bounded stages", async () => {
  const original = githubUpstream.fetch;
  const log = console.error;
  const logs: unknown[][] = [];
  console.error = (...args) => logs.push(args);
  try {
    const release = [{ tag_name: "v1.0.0", assets: [], body: "secret" }];
    for (
      const [stage, version, response] of [
        ["fetch", null, null],
        ["http", null, new Response("secret", { status: 503 })],
        ["decode", null, new Response("secret")],
        ["compare", "secret", Response.json(release)],
        ["no_match", "2.0.0", Response.json(release)],
        ["assets", "0.1.0", Response.json([{ tag_name: "v1.0.0" }])],
      ] as const
    ) {
      githubUpstream.fetch = async () => {
        if (!response) throw new Error("secret");
        return response;
      };
      const failed = await getLatest(false, version, null, "secret", {
        gte,
        lt,
      }).then(() => false, () => true);
      if (!failed) throw new Error(`Expected rejection: ${stage}`);
    }
    if (
      JSON.stringify(logs) !==
        JSON.stringify(
          ["fetch", "http", "decode", "compare", "no_match", "assets"].map(
            (stage) => ["latest_failed", {
              stage,
              ...(stage === "fetch" ? { failure: "unexpected" } : {}),
              ...(stage === "http" ? { status: 503 } : {}),
            }],
          ),
        )
    ) throw new Error("Unexpected diagnostics");
  } finally {
    githubUpstream.fetch = original;
    console.error = log;
  }
});

import assert from "node:assert/strict";
import { installerRoute } from "./routes/appinstaller.ts";
import route, { latestRoute } from "./routes/latest.ts";
Deno.test("latest status and channel selection", async () => {
  const original = githubUpstream.fetch;
  try {
    githubUpstream.fetch = async () =>
      Response.json(
        ["v1.0.0", "2.0.0", "v3.0.0-beta", "bad", "v4.0.0"].map((
          tag_name,
          i,
        ) => ({
          tag_name,
          assets: [],
          body: "",
          draft: i === 4,
          prerelease: i === 2,
        })),
      );
    for (
      const [query, status, tag] of [
        ["bad", 400, null],
        ["5.0.0", 404, null],
        [
          "2.0.0",
          200,
          "2.0.0",
        ],
        ["1.0.0&prerelease", 200, "v3.0.0-beta"],
        ["2.0.0", 200, "2.0.0"],
        ["v1.0.7", 200, "2.0.0"],
      ] as const
    ) {
      const res = await route.request("/latest?version=" + query);
      if (
        res.status !== status || (tag && (await res.json()).tag_name !== tag)
      ) throw Error(query + ": " + res.status);
    }
    githubUpstream.fetch = async () => {
      throw Error("offline");
    };
    const res = await route.request("/latest");
    if (res.status !== 503 || res.headers.get("cache-control") !== "no-store") {
      throw Error("offline");
    }
  } finally {
    githubUpstream.fetch = original;
  }
});

Deno.test("snapshot routes use worker bindings, local notes and channel-safe SemVer order", async () => {
  const env = { TEST: true };
  const snapshot = {
    verifiedAt: Date.now(),
    complete: true,
    notes: { "zh:v0.80.0": "翻译" },
    releases: ["v0.70.0", "v0.80.0", "v0.90.0-beta", "v0.85.0", "v1.0.0"].map((
      tag_name,
      i,
    ) => ({
      tag_name,
      draft: i === 4,
      prerelease: i === 3,
      body: tag_name,
      assets: ["a.asar", "a.asar.gz", "a.zip"].map((name) => ({
        name,
        browser_download_url: "https://example.com/" + name,
      })),
    })),
  };
  let offline = false, calls = 0;
  const read = async (e: unknown) => {
    assert.equal(e, env);
    if (offline) throw Error();
    return snapshot;
  };
  const original = githubUpstream.fetch;
  githubUpstream.fetch = async () => {
    calls++;
    throw Error();
  };
  try {
    const app = latestRoute(read);
    const installer = installerRoute(read);
    const request = async (q: string, status = 200) => {
      const res = await app.request("/latest?" + q, {
        headers: { "Accept-Language": "zh-CN" },
      }, env);
      assert.equal(res.status, status, q);
      assert.equal(res.headers.get("cache-control"), "no-store");
      return res.json();
    };
    for (const q of ["", "prerelease=false", "version=0.70.0&prerelease=0"]) {
      assert.equal((await request(q)).tag_name, "v0.80.0");
    }
    for (const q of ["", "=1", "=true"]) {
      assert.equal((await request("prerelease" + q)).tag_name, "v0.90.0-beta");
    }
    const old = await request("version=0.61.0");
    assert.equal(old.assets.length, 1);
    assert.equal(old.body, "翻译\n\nv0.70.0");
    assert.equal((await request("version=0.62.0")).assets.length, 3);
    const unavailable = async () => {
      const response = await installer.request("/appinstaller", {}, env);
      assert.equal(response.status, 503);
      assert.doesNotMatch(await response.text(), /\/appx\?/);
    };
    await unavailable();
    const stable = snapshot.releases[1];
    const asset = {
      name: "xmcl-0.80.0-win32-x64.appx",
      browser_download_url: "https://example.com/appx",
      state: "starter",
    };
    stable.assets.push(asset);
    await unavailable();
    asset.state = "uploaded";
    for (const tag of ["0.80.0", "v0.80.0+build", "v65536.0.0"]) {
      stable.tag_name = tag;
      asset.name = `xmcl-${tag.replace(/^v/, "")}-win32-x64.appx`;
      await unavailable();
    }
    stable.tag_name = "v0.80.0";
    asset.name = "xmcl-0.80.0-win32-x64.appx";
    const manifest = await installer.request("/appinstaller", {}, env);
    assert.match(await manifest.text(), /Version="0.80.0.0"/);
    assert.equal(manifest.headers.get("cache-control"), "no-store");
    await request("version=v1.0.7", 404);
    snapshot.complete = false;
    await request("", 503);
    await unavailable();
    await request("version=v1.0.7", 503);
    snapshot.complete = true;
    snapshot.verifiedAt -= 301000;
    await request("version=v1.0.7", 503);
    await request("");
    offline = true;
    await request("", 503);
    assert.equal(
      (await installer.request("/appinstaller", {}, env)).status,
      503,
    );
    assert.equal(calls, 0);
  } finally {
    githubUpstream.fetch = original;
  }
});

Deno.test("Latest foreground reports only bounded causes and active cooldowns on both routes", async () => {
  const old = githubUpstream.fetch, clock = Date.now, log = console.error;
  let now = 1000000;
  const events: unknown[][] = [];
  try {
    Date.now = () => now;
    console.error = (...args) => events.push(args);
    const endpoints = [route, installerRoute()];
    async function check(status: number, retry: string | null) {
      for (const [i, app] of endpoints.entries()) {
        const r = await app.request(i ? "/appinstaller" : "/latest");
        assert.equal(r.status, status);
        assert.equal(r.headers.get("retry-after"), retry);
        assert.equal(r.headers.get("cache-control"), "no-store");
        assert.doesNotMatch(await r.text(), /private-fixture/);
      }
    }
    for (
      const [kind, expected] of [
        ["timeout", "entry_cooldown"],
        ["transport", "entry_cooldown"],
        ["body", "entry_cooldown"],
        ["http", "host_cooldown"],
      ] as const
    ) {
      let calls = 0;
      const client = new GitHubUpstreamClient(
        async () => {
          calls++;
          if (kind === "http") {
            return new Response("private-fixture", {
              status: 429,
              headers: { "Retry-After": "60" },
            });
          }
          if (kind === "body") {
            return new Response(
              new ReadableStream({
                start(c) {
                  c.error(new Error("private-fixture"));
                },
              }),
            );
          }
          if (kind === "timeout") {
            throw new DOMException("private-fixture", "TimeoutError");
          }
          throw new Error("private-fixture");
        },
        () => now,
        { warn() {} },
      );
      githubUpstream.fetch = client.fetch.bind(client);
      await check(503, "60");
      now += 1501;
      await check(503, "59");
      assert.equal(calls, 1);
      assert.deepEqual(
        events.splice(0).map((e) => (e[1] as { failure: string }).failure),
        [kind, expected, expected, expected],
      );
    }
    for (
      const error of [
        new Error("private-fixture"),
        { retryAt: now + 5000 },
        new GitHubUpstreamError(503, now + 60000, "capacity"),
        ...[now, now - 1, now + 3600001, NaN, Infinity].map((at) =>
          new GitHubUpstreamError(503, at)
        ),
      ]
    ) {
      githubUpstream.fetch = async () => {
        throw error;
      };
      await check(503, null);
    }
    githubUpstream.fetch = async () => Response.json([]);
    await check(404, null);
    assert.doesNotMatch(JSON.stringify(events), /private-fixture/);
  } finally {
    githubUpstream.fetch = old;
    Date.now = clock;
    console.error = log;
  }
});
