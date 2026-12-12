export interface DedicatedV1DnsProvider {
  upsertARecord(fqdn: string, ip: string): Promise<void>;
  deleteARecord(fqdn: string): Promise<void>;
}

export interface CloudflareDnsClientOptions {
  apiToken: string;
  zoneId: string;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
}

interface CloudflareDnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  ttl?: number;
  proxied?: boolean;
}

interface CloudflareApiResponse<T> {
  success: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: T;
}

const DEFAULT_CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

export class CloudflareDnsClient implements DedicatedV1DnsProvider {
  private readonly apiToken: string;
  private readonly zoneId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly recordsBaseUrl: string;

  constructor(options: CloudflareDnsClientOptions) {
    this.apiToken = options.apiToken;
    this.zoneId = options.zoneId;
    this.fetchImpl = options.fetchImpl ??
      ((input, init) => globalThis.fetch(input, init));
    const base = (options.apiBaseUrl ?? DEFAULT_CLOUDFLARE_API_BASE).replace(
      /\/+$/,
      "",
    );
    this.recordsBaseUrl = `${base}/zones/${encodeURIComponent(this.zoneId)}/dns_records`;
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiToken}`,
      "Content-Type": "application/json",
    };
  }

  private async requestJson<T>(
    url: string,
    init: RequestInit,
  ): Promise<CloudflareApiResponse<T>> {
    const fetchFn = this.fetchImpl;
    const res = await fetchFn(url, {
      ...init,
      headers: {
        ...this.headers(),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    const text = await res.text();
    let parsed: CloudflareApiResponse<T> | undefined;
    try {
      parsed = text ? (JSON.parse(text) as CloudflareApiResponse<T>) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!res.ok || !parsed || parsed.success !== true) {
      const detail = parsed?.errors?.map((e) => e.message).filter(Boolean).join("; ") ||
        text.slice(0, 200) ||
        `HTTP ${res.status}`;
      throw new Error(`Cloudflare DNS API error (${res.status}): ${detail}`);
    }
    return parsed;
  }

  private async listARecords(fqdn: string): Promise<CloudflareDnsRecord[]> {
    const url = `${this.recordsBaseUrl}?type=A&name=${encodeURIComponent(fqdn)}`;
    const body = await this.requestJson<CloudflareDnsRecord[]>(url, {
      method: "GET",
    });
    return Array.isArray(body.result) ? body.result : [];
  }

  async upsertARecord(fqdn: string, ip: string): Promise<void> {
    const existing = await this.listARecords(fqdn);
    const payload = JSON.stringify({
      type: "A",
      name: fqdn,
      content: ip,
      ttl: 60,
      proxied: false,
    });

    if (existing.length > 0) {
      const primary = existing[0];
      await this.requestJson<CloudflareDnsRecord>(
        `${this.recordsBaseUrl}/${encodeURIComponent(primary.id)}`,
        {
          method: "PUT",
          body: payload,
        },
      );
      return;
    }

    await this.requestJson<CloudflareDnsRecord>(this.recordsBaseUrl, {
      method: "POST",
      body: payload,
    });
  }

  async deleteARecord(fqdn: string): Promise<void> {
    const existing = await this.listARecords(fqdn);
    for (const record of existing) {
      await this.requestJson<{ id: string }>(
        `${this.recordsBaseUrl}/${encodeURIComponent(record.id)}`,
        {
          method: "DELETE",
        },
      );
    }
  }
}
