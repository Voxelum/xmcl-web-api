import { githubUpstream } from "./githubUpstream.ts";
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
