import {
  CloudflareDnsClient,
  type DedicatedV1DnsProvider,
} from "../cloudflareDns.ts";
import { readDedicatedSecret, type SecretValue } from "./blobStore.ts";

export interface DedicatedV1DnsEnv {
  CLOUDFLARE_DNS_API_TOKEN?: SecretValue;
  CLOUDFLARE_DNS_ZONE_ID?: string;
}

export interface DedicatedV1DnsDeps {
  dns?: DedicatedV1DnsProvider;
  fetchImpl?: typeof fetch;
}

export async function resolveDnsProvider(
  env: DedicatedV1DnsEnv,
  deps: DedicatedV1DnsDeps,
): Promise<DedicatedV1DnsProvider | undefined> {
  if (deps.dns) return deps.dns;
  const apiToken = await readDedicatedSecret(env.CLOUDFLARE_DNS_API_TOKEN);
  const zoneId = env.CLOUDFLARE_DNS_ZONE_ID?.trim();
  if (!apiToken || !zoneId) return undefined;
  return new CloudflareDnsClient({
    apiToken,
    zoneId,
    fetchImpl: deps.fetchImpl,
  });
}

export async function syncDnsUpsertForHostname(
  env: DedicatedV1DnsEnv,
  deps: DedicatedV1DnsDeps,
  hostname: string | undefined,
  ip: string,
): Promise<void> {
  if (!ip || !hostname) return;
  const dns = await resolveDnsProvider(env, deps);
  if (!dns) return;
  try {
    await dns.upsertARecord(hostname, ip);
  } catch (err) {
    console.warn(
      `[dedicated-v1] best-effort DNS upsert failed for ${hostname} -> ${ip}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function syncDnsDeleteForHostname(
  env: DedicatedV1DnsEnv,
  deps: DedicatedV1DnsDeps,
  hostname: string | undefined,
): Promise<void> {
  if (!hostname) return;
  const dns = await resolveDnsProvider(env, deps);
  if (!dns) return;
  try {
    await dns.deleteARecord(hostname);
  } catch (err) {
    console.warn(
      `[dedicated-v1] best-effort DNS delete failed for ${hostname}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function syncDnsSubdomainTransition(
  env: DedicatedV1DnsEnv,
  deps: DedicatedV1DnsDeps,
  input: {
    previousHostname?: string;
    nextHostname?: string;
    ip?: string;
  },
): Promise<void> {
  const dns = await resolveDnsProvider(env, deps);
  if (!dns) return;
  if (input.nextHostname && input.ip) {
    try {
      await dns.upsertARecord(input.nextHostname, input.ip);
    } catch (err) {
      console.warn(
        `[dedicated-v1] best-effort DNS upsert failed for ${input.nextHostname} -> ${input.ip}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  if (
    input.previousHostname &&
    input.previousHostname !== input.nextHostname
  ) {
    try {
      await dns.deleteARecord(input.previousHostname);
    } catch (err) {
      console.warn(
        `[dedicated-v1] best-effort DNS delete failed for ${input.previousHostname}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}
