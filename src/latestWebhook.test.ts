import { createHash, createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { latestWebhook } from "./latestWebhook.ts";

const secret = "offline-test";
const body = JSON.stringify(
  {
    action: "published",
    repository: { full_name: "voxelum/x-minecraft-launcher" },
    release: { body: "未验证的内容" },
  },
  null,
  2,
);
function request(raw = body, event = "release") {
  return new Request("https://example.invalid", {
    method: "POST",
    body: raw,
    headers: {
      "X-GitHub-Event": event,
      "X-Hub-Signature-256": "sha256=" +
        createHmac("sha256", secret).update(raw).digest("hex"),
    },
  });
}

Deno.test("signed raw bytes determine delivery independently of unsigned headers", async () => {
  const seen: string[] = [];
  for (const id of ["one", "two"]) {
    const req = request();
    req.headers.set("X-GitHub-Delivery", id);
    const response = await latestWebhook(req, secret, async (delivery) => {
      seen.push(delivery);
      return new Response(secret, { status: 202 });
    });
    assert.equal(response.status, 202);
    assert.equal(await response.text(), "");
  }
  const expected = createHash("sha256").update(body).digest("hex");
  assert.deepEqual(seen, [expected, expected]);
  assert.equal(
    (await latestWebhook(request(), secret, async () => {
      throw Error(secret);
    })).status,
    503,
  );
});

Deno.test("reject or ignore without triggering or echoing", async () => {
  const tampered = request(body.trim() + " ");
  tampered.headers.set(
    "X-Hub-Signature-256",
    request().headers.get("X-Hub-Signature-256")!,
  );
  const unsigned = request();
  unsigned.headers.delete("X-Hub-Signature-256");
  const oversized = request("x".repeat(1024 * 1024 + 1));
  oversized.headers.delete("Content-Length");
  const cases: [Request, number, string?][] = [
    [tampered, 401],
    [unsigned, 401],
    [oversized, 413],
    [request(), 503, ""],
    [request("{"), 400],
    [request(body.replace("voxelum", "other")), 403],
    [request(body, "ping"), 204],
    [request(body, "push"), 204],
    [request(body.replace("published", "unknown")), 204],
    [request(body.replace("release", "issue")), 400],
  ];
  let calls = 0;
  for (const [req, status, key = secret] of cases) {
    const response = await latestWebhook(req, key, async () => {
      calls++;
      return new Response();
    });
    assert.equal(response.status, status);
    assert.equal(await response.text(), "");
  }
  assert.equal(calls, 0);
});

Deno.test("repository matches only the exact path ignoring ASCII case", async () => {
  const payload = JSON.parse(body);
  let calls = 0;
  for (
    const name of [
      "Voxelum/X-Minecraft-Launcher",
      [payload.repository.full_name],
      null,
      1,
      payload.repository.full_name + "/extra",
    ]
  ) {
    payload.repository.full_name = name;
    const response = await latestWebhook(
      request(JSON.stringify(payload)),
      secret,
      async () => {
        calls++;
        return new Response();
      },
    );
    assert.equal(
      response.status,
      name === "Voxelum/X-Minecraft-Launcher" ? 200 : 403,
    );
  }
  assert.equal(calls, 1);
});
