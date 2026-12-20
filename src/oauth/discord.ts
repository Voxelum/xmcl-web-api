import { RemoteOAuthAdapter } from "./types.ts";

// Worker bindings are runtime values. Never coerce numeric snowflakes (they
// may already have lost precision), or let a bad binding break other providers.
function binding(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

export function createDiscordOAuth(options: {
  clientId: unknown;
  clientSecret?: unknown;
  redirectUris: string[];
  fetch?: typeof globalThis.fetch;
}) {
  const clientId = binding(options.clientId);
  return new RemoteOAuthAdapter({
    declaration: {
      provider: "discord",
      issuer: "https://discord.com",
      authorizationEndpoint: "https://discord.com/oauth2/authorize",
      tokenEndpoint: "https://discord.com/api/oauth2/token",
      userInfoEndpoint: "https://discord.com/api/users/@me",
      clientId,
      audience: clientId,
      subjectClaim: "id",
      scopes: ["identify"],
      redirectUris: options.redirectUris,
      credentialVerification: "provider_userinfo",
      // Discord is browser-OAuth-only in the launcher. Browser availability is
      // determined by clientId; launcher-exchange accepts only existing
      // Microsoft and Modrinth credentials.
      launcherAvailable: false,
    },
    clientSecret: binding(options.clientSecret) || undefined,
    fetch: options.fetch,
    mapUser: (body) => ({
      subject: body.id,
      displayName: body.global_name ?? body.username,
    }),
  });
}
