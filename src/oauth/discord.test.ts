import assert from "node:assert/strict";
import { createDiscordOAuth } from "./discord.ts";

const input = {
  code: "fixture",
  codeVerifier: "verifier",
  redirectUri: "https://example.invalid/callback",
};

Deno.test("Discord authorization and form exchange use the same normalized client", async () => {
  const requests: Request[] = [];
  const adapter = createDiscordOAuth({
    clientId: " 123\n",
    clientSecret: " a+b&c=\r\n",
    redirectUris: [input.redirectUri],
    fetch: async (url, init) => {
      requests.push(new Request(url, init));
      return Response.json(
        requests.length === 1 ? { access_token: "fixture" } : { id: "subject" },
      );
    },
  });
  const url = new URL(
    adapter.authorizationUrl({
      state: "state",
      nonce: "nonce",
      codeChallenge: "challenge",
      redirectUri: input.redirectUri,
    }),
  );
  assert.equal(url.searchParams.get("client_id"), "123");
  assert.equal(url.searchParams.has("client_secret"), false);
  assert.equal((await adapter.exchange(input)).subject, "subject");
  const [token, profile] = requests;
  assert.equal(token.url, "https://discord.com/api/oauth2/token");
  assert.equal(token.method, "POST");
  assert.equal(
    token.headers.get("content-type"),
    "application/x-www-form-urlencoded",
  );
  assert.deepEqual(
    Object.fromEntries(new URLSearchParams(await token.text())),
    {
      grant_type: "authorization_code",
      client_id: "123",
      client_secret: "a+b&c=",
      code: input.code,
      code_verifier: input.codeVerifier,
      redirect_uri: input.redirectUri,
    },
  );
  assert.equal(requests.length, 2);
  assert.equal(adapter.declaration.audience, "123");
  assert.equal(adapter.declaration.launcherAvailable, false);
  assert.equal(profile.url, "https://discord.com/api/users/@me");
  assert.equal(profile.headers.get("authorization"), "Bearer fixture");
});

Deno.test("Discord 401 invalid_client stops before userinfo without retry", async () => {
  let calls = 0;
  const adapter = createDiscordOAuth({
    clientId: "123",
    clientSecret: "fixture",
    redirectUris: [],
    fetch: async () => {
      calls++;
      return Response.json({ error: "invalid_client" }, { status: 401 });
    },
  });
  await assert.rejects(adapter.exchange(input), { code: "provider_rejected" });
  assert.equal(calls, 1);
});

Deno.test("Discord omits absent, blank or non-text optional secrets", async () => {
  for (const clientSecret of [undefined, " \t", 123, {}]) {
    const adapter = createDiscordOAuth({
      clientId: "123",
      clientSecret,
      redirectUris: [],
      fetch: async (_, init) => {
        if (init?.method === "POST") {
          assert.equal(
            (init.body as URLSearchParams).has("client_secret"),
            false,
          );
          return Response.json({ access_token: "fixture" });
        }
        return Response.json({ id: "subject" });
      },
    });
    assert.equal((await adapter.exchange(input)).subject, "subject");
  }
});

Deno.test("Discord logs no arbitrary error labels, descriptions or network details", async () => {
  const logs: unknown[][] = [];
  const { warn, error } = console;
  console.warn = console.error = (...args) => logs.push(args);
  try {
    const adapter = createDiscordOAuth({
      clientId: "123",
      redirectUris: [],
      fetch: async () => {
        if (logs.length) {
          throw Object.assign(new Error("private"), { name: "private" });
        }
        return Response.json({
          error: "invalid_client private",
          error_description: "private",
        }, { status: 401 });
      },
    });
    await assert.rejects(adapter.exchange(input), {
      code: "provider_rejected",
    });
    await assert.rejects(adapter.exchange(input), {
      code: "provider_unavailable",
    });
    const base = { provider: "discord", endpointHost: "discord.com" };
    assert.deepEqual(logs, [
      ["OAuth provider rejected request", {
        ...base,
        status: 401,
        providerError: "unknown",
      }],
      ["OAuth provider request failed", { ...base, error: "NetworkError" }],
    ]);
  } finally {
    console.warn = warn;
    console.error = error;
  }
});
