import type { CloudflareAiBinding } from "./types.ts";

export const AGNES_CHAT_COMPLETIONS_URL =
  "https://apihub.agnes-ai.com/v1/chat/completions";
export const DEFAULT_AGNES_MODEL = "agnes-3.5-flash";
export const DEEPSEEK_CHAT_COMPLETIONS_URL =
  "https://api.deepseek.com/v1/chat/completions";
export const DEFAULT_DEEPSEEK_MODEL = "deepseek-v4-flash";
export const DEFAULT_CLOUDFLARE_AI_MODEL = "minimax/m4";

export type AiProviderName = "agnes" | "deepseek" | "cloudflare";

export interface AiDispatchResult {
  provider: AiProviderName;
  model: string;
  response: Response;
}

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 15 * 60_000;
const MAX_KEYS = 64;

export type AgnesFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export const defaultAgnesFetch: AgnesFetch = (input, init) =>
  fetch(input, init);

interface KeyState {
  key: string;
  cooldownUntil: number;
}

export class AgnesConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgnesConfigurationError";
  }
}

export class AgnesUpstreamError extends Error {
  constructor(
    readonly provider: AiProviderName,
    readonly causeName: string,
    readonly causeMessage: string,
  ) {
    super("AI upstream request failed");
    this.name = "AgnesUpstreamError";
  }
}

function parseApiKeys(
  value: string | undefined,
  variableName: string,
  required: boolean,
): string[] {
  if (!value) {
    if (!required) return [];
    throw new AgnesConfigurationError(`${variableName} is not configured`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new AgnesConfigurationError(
      `${variableName} must be a JSON array of strings`,
    );
  }
  if (
    !Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_KEYS ||
    parsed.some((key) =>
      typeof key !== "string" || key.trim().length === 0 ||
      key.length > 2_048
    )
  ) {
    throw new AgnesConfigurationError(
      `${variableName} must contain between 1 and ${MAX_KEYS} non-empty strings`,
    );
  }

  const keys = [...new Set(parsed.map((key) => key.trim()))];
  if (keys.length !== parsed.length) {
    throw new AgnesConfigurationError(
      `${variableName} must not contain duplicate keys`,
    );
  }
  return keys;
}

export function parseAgnesApiKeys(value: string | undefined): string[] {
  return parseApiKeys(value, "AGNES_API_KEYS", true);
}

export function parseOptionalAgnesApiKeys(value: string | undefined): string[] {
  return parseApiKeys(value, "AGNES_API_KEYS", false);
}

export function parseDeepSeekApiKeys(value: string | undefined): string[] {
  return parseApiKeys(value, "DEEPSEEK_API_KEYS", false);
}

export class AgnesClient {
  private readonly keys: KeyState[];
  private cursor = 0;

  constructor(
    keys: readonly string[],
    private readonly fetcher: AgnesFetch = defaultAgnesFetch,
    private readonly now: () => number = Date.now,
    private readonly endpoint = AGNES_CHAT_COMPLETIONS_URL,
    private readonly model?: string,
  ) {
    if (keys.length === 0) {
      throw new AgnesConfigurationError("At least one Agnes key is required");
    }
    this.keys = keys.map((key) => ({ key, cooldownUntil: 0 }));
  }

  async chatCompletions(
    body: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const attempted = new Set<number>();
    let latestRateLimited: Response | undefined;
    let latestNetworkError:
      | {
        provider: AiProviderName;
        causeName: string;
        causeMessage: string;
      }
      | undefined;

    while (attempted.size < this.keys.length) {
      const index = this.acquire(attempted);
      if (index === undefined) break;
      attempted.add(index);

      let response: Response;
      try {
        response = await this.fetcher(this.endpoint, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.keys[index].key}`,
            "content-type": "application/json",
          },
          body: this.model ? replaceRequestModel(body, this.model) : body,
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        latestNetworkError = {
          provider: this.endpoint === DEEPSEEK_CHAT_COMPLETIONS_URL
            ? "deepseek"
            : "agnes",
          causeName: error instanceof Error ? error.name : "UnknownError",
          causeMessage: error instanceof Error
            ? error.message.slice(0, 200)
            : String(error).slice(0, 200),
        };
        continue;
      }

      if (response.status !== 429) {
        await latestRateLimited?.body?.cancel().catch(() => {});
        return response;
      }

      this.keys[index].cooldownUntil = this.now() +
        rateLimitCooldownMs(response.headers, this.now());
      await latestRateLimited?.body?.cancel().catch(() => {});
      latestRateLimited = response;
    }

    if (latestRateLimited) return latestRateLimited;
    if (latestNetworkError) {
      throw new AgnesUpstreamError(
        latestNetworkError.provider,
        latestNetworkError.causeName,
        latestNetworkError.causeMessage,
      );
    }

    const retryAfterSeconds = Math.max(
      1,
      Math.ceil(
        (Math.min(...this.keys.map((state) => state.cooldownUntil)) -
          this.now()) / 1_000,
      ),
    );
    return new Response(
      JSON.stringify({
        error: {
          message: "All Agnes API keys are temporarily rate limited",
          type: "rate_limit_error",
          code: "rate_limit_exceeded",
        },
      }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": String(retryAfterSeconds),
        },
      },
    );
  }

  private acquire(attempted: ReadonlySet<number>): number | undefined {
    const now = this.now();
    for (let offset = 0; offset < this.keys.length; offset += 1) {
      const index = (this.cursor + offset) % this.keys.length;
      if (
        !attempted.has(index) &&
        this.keys[index].cooldownUntil <= now
      ) {
        this.cursor = (index + 1) % this.keys.length;
        return index;
      }
    }
    return undefined;
  }
}

export interface CloudflareAiClientOptions {
  binding?: CloudflareAiBinding;
  accountId?: string;
  apiToken?: string;
  model?: string;
  fetcher?: AgnesFetch;
}

export class CloudflareAiClient {
  readonly model: string;
  private readonly binding?: CloudflareAiBinding;
  private readonly accountId?: string;
  private readonly apiToken?: string;
  private readonly fetcher: AgnesFetch;

  constructor(options: CloudflareAiClientOptions) {
    this.binding = options.binding;
    this.accountId = options.accountId?.trim() || undefined;
    this.apiToken = options.apiToken?.trim() || undefined;
    this.model = options.model?.trim() || DEFAULT_CLOUDFLARE_AI_MODEL;
    this.fetcher = options.fetcher ?? defaultAgnesFetch;
    if (!this.binding && !(this.accountId && this.apiToken)) {
      throw new AgnesConfigurationError(
        "Cloudflare AI requires either the AI binding or CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_AI_API_TOKEN",
      );
    }
  }

  async chatCompletions(
    body: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (this.binding) {
      try {
        const { model: _ignored, ...input } = parsed;
        const result = await this.binding.run(this.model, input, {
          returnRawResponse: true,
        });
        if (result instanceof Response) {
          return result;
        }
        if (result instanceof ReadableStream) {
          return new Response(result, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      } catch (error) {
        throw new AgnesUpstreamError(
          "cloudflare",
          error instanceof Error ? error.name : "UnknownError",
          error instanceof Error
            ? error.message.slice(0, 200)
            : String(error).slice(0, 200),
        );
      }
    }

    const endpoint =
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.accountId!)}/ai/v1/chat/completions`;
    try {
      return await this.fetcher(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiToken!}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...parsed, model: this.model }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      throw new AgnesUpstreamError(
        "cloudflare",
        error instanceof Error ? error.name : "UnknownError",
        error instanceof Error
          ? error.message.slice(0, 200)
          : String(error).slice(0, 200),
      );
    }
  }
}

function replaceRequestModel(body: string, model: string): string {
  const parsed = JSON.parse(body) as Record<string, unknown>;
  return JSON.stringify({ ...parsed, model });
}

interface ProviderEntry {
  name: AiProviderName;
  model: string;
  call(body: string, signal?: AbortSignal): Promise<Response>;
}

export interface AiProviderClientOptions {
  agnesKeys?: readonly string[];
  agnesModel?: string;
  deepSeekKeys?: readonly string[];
  deepSeekModel?: string;
  cloudflare?: CloudflareAiClientOptions;
  fetcher?: AgnesFetch;
  now?: () => number;
  random?: () => number;
}

export class AiProviderClient {
  private readonly providers: Map<AiProviderName, ProviderEntry> = new Map();
  private readonly random: () => number;

  constructor(
    agnesKeysOrOptions: readonly string[] | AiProviderClientOptions,
    deepSeekKeys: readonly string[] = [],
    deepSeekModel = DEFAULT_DEEPSEEK_MODEL,
    fetcher: AgnesFetch = defaultAgnesFetch,
    now: () => number = Date.now,
  ) {
    let options: AiProviderClientOptions;
    if (Array.isArray(agnesKeysOrOptions)) {
      options = {
        agnesKeys: agnesKeysOrOptions,
        deepSeekKeys,
        deepSeekModel,
        fetcher,
        now,
      };
    } else {
      options = agnesKeysOrOptions as AiProviderClientOptions;
    }

    const activeFetcher = options.fetcher ?? defaultAgnesFetch;
    const activeNow = options.now ?? Date.now;
    this.random = options.random ?? Math.random;

    if (options.agnesKeys && options.agnesKeys.length > 0) {
      const agnesModel = options.agnesModel?.trim() || DEFAULT_AGNES_MODEL;
      const client = new AgnesClient(
        options.agnesKeys,
        activeFetcher,
        activeNow,
        AGNES_CHAT_COMPLETIONS_URL,
        agnesModel,
      );
      this.providers.set("agnes", {
        name: "agnes",
        model: agnesModel,
        call: (body, signal) => client.chatCompletions(body, signal),
      });
    }

    if (options.deepSeekKeys && options.deepSeekKeys.length > 0) {
      const dsModel = options.deepSeekModel?.trim() || DEFAULT_DEEPSEEK_MODEL;
      const client = new AgnesClient(
        options.deepSeekKeys,
        activeFetcher,
        activeNow,
        DEEPSEEK_CHAT_COMPLETIONS_URL,
        dsModel,
      );
      this.providers.set("deepseek", {
        name: "deepseek",
        model: dsModel,
        call: (body, signal) => client.chatCompletions(body, signal),
      });
    }

    if (
      options.cloudflare &&
      (options.cloudflare.binding ||
        (options.cloudflare.accountId?.trim() &&
          options.cloudflare.apiToken?.trim()))
    ) {
      const cfClient = new CloudflareAiClient({
        ...options.cloudflare,
        fetcher: activeFetcher,
      });
      this.providers.set("cloudflare", {
        name: "cloudflare",
        model: cfClient.model,
        call: (body, signal) => cfClient.chatCompletions(body, signal),
      });
    }

    if (this.providers.size === 0) {
      throw new AgnesConfigurationError(
        "At least one AI provider (Agnes, DeepSeek, or Cloudflare) must be configured",
      );
    }
  }

  availableProviders(): AiProviderName[] {
    return [...this.providers.keys()];
  }

  private buildOrder(override?: AiProviderName): ProviderEntry[] {
    const all = [...this.providers.values()];
    if (override) {
      const preferred = this.providers.get(override);
      const rest = this.shuffle(all.filter((p) => p.name !== override));
      return preferred ? [preferred, ...rest] : rest;
    }
    return this.shuffle(all);
  }

  private shuffle<T>(items: T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  async chatCompletionsWithMeta(
    body: string,
    signal?: AbortSignal,
    override?: AiProviderName,
    allowedProviders?: readonly AiProviderName[],
  ): Promise<AiDispatchResult> {
    const allowedSet = allowedProviders ? new Set(allowedProviders) : undefined;
    const order = this.buildOrder(override).filter((entry) =>
      !allowedSet || allowedSet.has(entry.name)
    );
    if (order.length === 0) {
      throw new AgnesConfigurationError("No AI provider available for dispatch");
    }
    let lastResponse: AiDispatchResult | undefined;
    let lastError: AgnesUpstreamError | undefined;

    for (let i = 0; i < order.length; i += 1) {
      const entry = order[i];
      const hasMore = i < order.length - 1;
      try {
        const response = await entry.call(body, signal);
        const shouldFallback = response.status === 401 ||
          response.status === 402 ||
          response.status === 403 ||
          response.status === 429 ||
          response.status >= 500;
        if (!shouldFallback) {
          await lastResponse?.response.body?.cancel().catch(() => {});
          return { provider: entry.name, model: entry.model, response };
        }
        await lastResponse?.response.body?.cancel().catch(() => {});
        lastResponse = { provider: entry.name, model: entry.model, response };
        if (!hasMore) return lastResponse;
      } catch (error) {
        if (error instanceof AgnesUpstreamError) {
          lastError = error;
          if (!hasMore) {
            if (lastResponse) return lastResponse;
            throw lastError;
          }
          continue;
        }
        throw error;
      }
    }

    if (lastResponse) return lastResponse;
    throw lastError ??
      new AgnesConfigurationError("No AI provider available for dispatch");
  }

  async chatCompletions(
    body: string,
    signal?: AbortSignal,
    override?: AiProviderName,
  ): Promise<Response> {
    const result = await this.chatCompletionsWithMeta(body, signal, override);
    return result.response;
  }
}

function rateLimitCooldownMs(headers: Headers, now: number): number {
  const retryAfter = headers.get("retry-after");
  let milliseconds: number | undefined;
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      milliseconds = seconds * 1_000;
    } else {
      const date = Date.parse(retryAfter);
      if (Number.isFinite(date)) milliseconds = date - now;
    }
  }

  if (milliseconds === undefined) {
    const reset = Number(headers.get("x-ratelimit-reset"));
    if (Number.isFinite(reset) && reset > 0) {
      milliseconds = reset * 1_000 - now;
    }
  }

  return Math.min(
    MAX_RATE_LIMIT_COOLDOWN_MS,
    Math.max(1_000, milliseconds ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS),
  );
}
