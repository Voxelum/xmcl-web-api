import { Hono } from "hono";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { type AppConfig, getConfig } from "../config.ts";
import {
  AgnesConfigurationError,
  type AgnesFetch,
  AgnesUpstreamError,
  AiProviderClient,
  type AiProviderName,
  DEFAULT_AGNES_MODEL,
  DEFAULT_CLOUDFLARE_AI_MODEL,
  DEFAULT_DEEPSEEK_MODEL,
  defaultAgnesFetch,
  parseDeepSeekApiKeys,
  parseOptionalAgnesApiKeys,
} from "../agnes.ts";
import { handleAccountError, requestId } from "../accountHttp.ts";
import { getAccountRuntime } from "../accountRuntime.ts";
import { BillingEntitlementReader } from "../entitlements.ts";
import {
  aiModelUnitMultiplier,
  AllowanceMeter,
  type OpenAiTokenUsage,
  resolveAiEscalationMaxTurns,
  resolveDeepSeekOverageMinorPer100kUnits,
} from "../allowanceMetering.ts";
import {
  resolveDedicatedAiEscalationsPerPeriod,
  resolvePlusAiEscalationsPerPeriod,
} from "../xmclPlus.ts";
import { isAccountInAllowlist } from "../accountAllowlist.ts";
import {
  buildLauncherAgentSystemPrompt,
  parseLauncherAgentRequestContext,
} from "../launcherAgentPrompt.ts";
import { MongoBillingStore } from "../ledger.ts";
import type { AccountRuntimeResolver } from "../middleware/xmclAuth.ts";
import { xmclAuth } from "../middleware/xmclAuth.ts";
import { proxyResponse } from "../proxy.ts";
import {
  type AiAuditRepository,
  MongoAiAuditRepository,
} from "../telemetry.ts";
import type { AppEnv } from "../types.ts";

export const CHAT_COMPLETIONS_MAX_BODY_BYTES = 4 * 1024 * 1024;

type ConfigResolver = (c: Context<AppEnv>) => AppConfig;
type AiEntitlementResolver = (
  c: Context<AppEnv>,
  accountId: string,
) => Promise<boolean>;
type AiAllowanceMeter =
  & Pick<
    AllowanceMeter,
    "reserveAi" | "releaseAi" | "settleAi"
  >
  & Partial<
    Pick<
      AllowanceMeter,
      "reserveEscalationOrPayg" | "releaseAiCash" | "settleAiCash"
    >
  >;
type AiAllowanceMeterResolver = (
  c: Context<AppEnv>,
) => Promise<AiAllowanceMeter>;
type AiAuditResolver = (c: Context<AppEnv>) => Promise<AiAuditRepository>;

const DEFAULT_MAX_COMPLETION_TOKENS = 8_192;

function openAiError(
  c: Context<AppEnv>,
  status: ContentfulStatusCode,
  message: string,
  code: string,
) {
  return c.json({
    error: {
      message,
      type: status >= 500 ? "server_error" : "invalid_request_error",
      code,
    },
  }, status);
}

async function readRequestBody(request: Request): Promise<Uint8Array> {
  const contentLength = request.headers.get("content-length");
  if (
    contentLength && /^[0-9]+$/.test(contentLength) &&
    Number(contentLength) > CHAT_COMPLETIONS_MAX_BODY_BYTES
  ) {
    throw new BodyTooLargeError();
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > CHAT_COMPLETIONS_MAX_BODY_BYTES) {
        await reader.cancel();
        throw new BodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

class BodyTooLargeError extends Error {}

function parseChatRequest(bytes: Uint8Array, defaultModel: string) {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const body = value as Record<string, unknown>;
  const launcherContext = parseLauncherAgentRequestContext(body.xmcl);
  const toolNames = parseToolNames(body.tools);
  if (
    !Array.isArray(body.messages) || body.messages.length === 0 ||
    !launcherContext || !toolNames ||
    body.messages.some((message) =>
      !message || typeof message !== "object" || Array.isArray(message) ||
      !["user", "assistant", "tool"].includes(
        String((message as Record<string, unknown>).role),
      )
    ) ||
    (body.stream !== undefined && typeof body.stream !== "boolean") ||
    (body.max_tokens !== undefined &&
      (!Number.isSafeInteger(body.max_tokens) ||
        Number(body.max_tokens) <= 0 ||
        Number(body.max_tokens) > DEFAULT_MAX_COMPLETION_TOKENS)) ||
    (body.model !== undefined &&
      (typeof body.model !== "string" || body.model.length === 0 ||
        body.model.length > 128))
  ) {
    return undefined;
  }
  const { xmcl: _xmcl, ...upstreamBody } = body;
  const maxTokens = Number(body.max_tokens ?? DEFAULT_MAX_COMPLETION_TOKENS);
  const requestBody = {
    ...upstreamBody,
    model: defaultModel,
    max_tokens: maxTokens,
    ...(body.stream
      ? {
        stream_options: {
          ...(
            body.stream_options && typeof body.stream_options === "object" &&
              !Array.isArray(body.stream_options)
              ? body.stream_options
              : {}
          ),
          include_usage: true,
        },
      }
      : {}),
    messages: [
      {
        role: "system",
        content: buildLauncherAgentSystemPrompt(launcherContext, toolNames),
      },
      ...body.messages,
    ],
  };
  const serialized = JSON.stringify(requestBody);
  return {
    body: serialized,
    stream: body.stream === true,
    providerOverride: launcherContext.provider,
    escalationId: launcherContext.escalationId,
    maximumUnits: new TextEncoder().encode(serialized).byteLength +
      maxTokens * 4,
  };
}

function parseUsageObject(value: unknown): OpenAiTokenUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const usage = (value as Record<string, unknown>).usage;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
    return undefined;
  }
  const record = usage as Record<string, unknown>;
  const details = record.prompt_tokens_details;
  const cached = details && typeof details === "object" &&
      !Array.isArray(details)
    ? (details as Record<string, unknown>).cached_tokens ?? 0
    : record.prompt_cache_hit_tokens ?? 0;
  if (
    !Number.isSafeInteger(record.prompt_tokens) ||
    !Number.isSafeInteger(record.completion_tokens) ||
    !Number.isSafeInteger(cached)
  ) return undefined;
  return {
    promptTokens: Number(record.prompt_tokens),
    cachedPromptTokens: Number(cached),
    completionTokens: Number(record.completion_tokens),
  };
}

export function parseAiUsage(
  contentType: string | null,
  payload: string,
): { usageId?: string; usage: OpenAiTokenUsage } | undefined {
  const values: unknown[] = [];
  if (contentType?.toLowerCase().includes("text/event-stream")) {
    for (const line of payload.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        values.push(JSON.parse(data));
      } catch {
        continue;
      }
    }
  } else {
    try {
      values.push(JSON.parse(payload));
    } catch {
      return undefined;
    }
  }
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const usage = parseUsageObject(values[index]);
    if (!usage) continue;
    const id = (values[index] as Record<string, unknown>).id;
    return {
      ...(typeof id === "string" && id ? { usageId: id } : {}),
      usage,
    };
  }
  return undefined;
}

function parseToolNames(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 256) return undefined;
  const names: string[] = [];
  for (const tool of value) {
    if (
      !tool || typeof tool !== "object" || Array.isArray(tool) ||
      (tool as Record<string, unknown>).type !== "function"
    ) return undefined;
    const fn = (tool as Record<string, unknown>).function;
    if (
      !fn || typeof fn !== "object" || Array.isArray(fn) ||
      typeof (fn as Record<string, unknown>).name !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(
        (fn as Record<string, unknown>).name as string,
      )
    ) return undefined;
    names.push((fn as Record<string, unknown>).name as string);
  }
  return names;
}

function configuredModel(config: AppConfig): string | undefined {
  const model = config.AGNES_DEFAULT_MODEL?.trim() || DEFAULT_AGNES_MODEL;
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model) ? model : undefined;
}

function parseProviderHeader(
  value: string | undefined,
): { valid: true; provider?: AiProviderName } | { valid: false } {
  if (!value) return { valid: true };
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "agnes" ||
    normalized === "deepseek" ||
    normalized === "cloudflare"
  ) {
    return { valid: true, provider: normalized };
  }
  return { valid: false };
}

function parseEscalationHeader(
  value: string | undefined,
): { valid: true; escalationId?: string } | { valid: false } {
  if (!value) return { valid: true };
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(trimmed)) return { valid: false };
  return { valid: true, escalationId: trimmed };
}

export function createChatCompletionsRoutes(
  resolveAccount: AccountRuntimeResolver = getAccountRuntime,
  fetcher: AgnesFetch = defaultAgnesFetch,
  resolveConfig: ConfigResolver = getConfig,
  resolveEntitlement: AiEntitlementResolver = async (c, accountId) =>
    (await new BillingEntitlementReader(
      new MongoBillingStore(await c.get("getDb")()),
    ).read(accountId)).ai,
  resolveMeter: AiAllowanceMeterResolver = async (c) => {
    const config = resolveConfig(c);
    return new AllowanceMeter(new MongoBillingStore(await c.get("getDb")()), {
      currency: config.BILLING_CURRENCY ?? "USD",
      dedicatedAiEscalationsPerPeriod: resolveDedicatedAiEscalationsPerPeriod(
        config,
      ),
      plusAiEscalationsPerPeriod: resolvePlusAiEscalationsPerPeriod(config),
      escalationMaxTurns: resolveAiEscalationMaxTurns(config),
      deepSeekOverageMinorPer100kUnits:
        resolveDeepSeekOverageMinorPer100kUnits(config),
    });
  },
  resolveAudit: AiAuditResolver = async (c) =>
    new MongoAiAuditRepository(await c.get("getDb")()),
) {
  const app = new Hono<AppEnv>();
  let client: AiProviderClient | undefined;
  let clientConfiguration: string | undefined;

  app.onError(handleAccountError);
  app.use(
    "/v1/chat/completions",
    xmclAuth(["ai:invoke"], resolveAccount),
  );
  app.use("/v1/chat/completions", async (c, next) => {
    const accountId = c.get("xmclPrincipal")!.accountId;
    const config = resolveConfig(c);
    const unlimited = await isAccountInAllowlist(
      c,
      accountId,
      config.XMCL_STAGING_ALLOWLIST_ACCOUNTS,
      resolveAccount,
    );
    if (!unlimited && !(await resolveEntitlement(c, accountId))) {
      return openAiError(
        c,
        402,
        "An active XMCL Together or shared hosting subscription is required",
        "ai_subscription_required",
      );
    }
    await next();
  });

  app.post("/v1/chat/completions", async (c) => {
    if (
      !c.req.header("content-type")?.toLowerCase().startsWith(
        "application/json",
      )
    ) {
      return openAiError(
        c,
        415,
        "Content-Type must be application/json",
        "unsupported_media_type",
      );
    }

    let bytes: Uint8Array;
    try {
      bytes = await readRequestBody(c.req.raw);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return openAiError(
          c,
          413,
          `Request body exceeds ${CHAT_COMPLETIONS_MAX_BODY_BYTES} bytes`,
          "request_too_large",
        );
      }
      throw error;
    }

    const config = resolveConfig(c);
    const model = configuredModel(config);
    if (!model) {
      return openAiError(
        c,
        503,
        "AI service configuration is invalid",
        "ai_service_not_configured",
      );
    }
    const parsed = parseChatRequest(bytes, model);
    const headerOverride = parseProviderHeader(
      c.req.header("x-xmcl-ai-provider"),
    );
    const escalationHeader = parseEscalationHeader(
      c.req.header("x-xmcl-ai-escalation-id"),
    );
    if (!parsed || !headerOverride.valid || !escalationHeader.valid) {
      return openAiError(
        c,
        400,
        "A valid XMCL agent context and non-system chat history are required",
        "invalid_chat_request",
      );
    }
    const providerOverride = parsed.providerOverride ?? headerOverride.provider;
    const explicitEscalationId = parsed.escalationId ??
      escalationHeader.escalationId;

    const accountId = c.get("xmclPrincipal")!.accountId;
    const unlimited = await isAccountInAllowlist(
      c,
      accountId,
      config.XMCL_STAGING_ALLOWLIST_ACCOUNTS,
      resolveAccount,
    );
    const authorizationId = `ai_${crypto.randomUUID().replaceAll("-", "")}`;
    const startedAt = Date.now();
    const audit = await resolveAudit(c);
    const recordAudit = async (
      event: Omit<
        Parameters<AiAuditRepository["record"]>[0],
        | "requestId"
        | "accountId"
        | "provider"
        | "model"
        | "durationMs"
        | "receivedAt"
      > & { provider?: string; model?: string },
    ) => {
      await audit.record({
        ...event,
        requestId: authorizationId,
        accountId,
        provider: event.provider ?? "agnes_or_deepseek",
        model: event.model ?? model,
        durationMs: Math.max(0, Date.now() - startedAt),
        receivedAt: new Date(),
      });
    };
    const recordSettledAudit = async (
      event: Parameters<typeof recordAudit>[0],
    ) => {
      try {
        await recordAudit(event);
      } catch (error) {
        console.error("AI audit persistence failed", {
          requestId: authorizationId,
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
      }
    };
    const meter = unlimited ? undefined : await resolveMeter(c);
    type BillingMode =
      | "unlimited"
      | "units"
      | "escalation_included"
      | "escalation_continuation"
      | "payg"
      | "fallback";
    let billingMode: BillingMode = unlimited ? "unlimited" : "units";
    let reserved = false;
    let cashReserved = false;
    let allowedProviders: readonly AiProviderName[] | undefined;
    const hasDeepSeek = parseDeepSeekApiKeys(config.DEEPSEEK_API_KEYS).length >
      0;

    if (!unlimited && meter) {
      const tryEscalationOrPayg = async () => {
        if (!meter.reserveEscalationOrPayg) return undefined;
        const escalationId = explicitEscalationId ?? authorizationId;
        return await meter.reserveEscalationOrPayg(
          accountId,
          authorizationId,
          escalationId,
          parsed.maximumUnits,
        );
      };

      const applyEscalationResult = (
        result: Awaited<ReturnType<typeof tryEscalationOrPayg>>,
      ): Response | "handled" | "unhandled" => {
        if (!result) return "unhandled";
        if (result.ok) {
          billingMode = result.mode;
          if (result.mode === "payg") cashReserved = true;
          if (hasDeepSeek) allowedProviders = ["deepseek"];
          return "handled";
        }
        if (result.reason === "no_escalation_entitlement") {
          return "unhandled";
        }
        if (result.reason === "escalation_turn_limit_exceeded") {
          return openAiError(
            c,
            429,
            "This AI escalation session has reached the maximum number of turns. Start a new escalation.",
            "ai_escalation_turn_limit_exceeded",
          );
        }
        return openAiError(
          c,
          402,
          "Your free monthly AI escalations are exhausted. Top up your balance to continue with pay-as-you-go DeepSeek usage.",
          "ai_balance_insufficient",
        );
      };

      if (explicitEscalationId && meter.reserveEscalationOrPayg) {
        const escalationOutcome = applyEscalationResult(
          await tryEscalationOrPayg(),
        );
        if (escalationOutcome instanceof Response) return escalationOutcome;
        if (escalationOutcome === "unhandled") {
          reserved = await meter.reserveAi(
            accountId,
            authorizationId,
            parsed.maximumUnits,
          );
          if (reserved) {
            billingMode = "units";
          } else {
            const hasAgnes = parseOptionalAgnesApiKeys(config.AGNES_API_KEYS)
              .length > 0;
            if (hasAgnes) {
              billingMode = "fallback";
              allowedProviders = ["agnes"];
            } else {
              return openAiError(
                c,
                402,
                "The AI allowance for this billing period is exhausted",
                "ai_allowance_exhausted",
              );
            }
          }
        }
      } else {
        reserved = await meter.reserveAi(
          accountId,
          authorizationId,
          parsed.maximumUnits,
        );
        if (reserved) {
          billingMode = "units";
        } else {
          const escalationOutcome = applyEscalationResult(
            await tryEscalationOrPayg(),
          );
          if (escalationOutcome instanceof Response) return escalationOutcome;
          if (escalationOutcome === "unhandled") {
            const hasAgnes = parseOptionalAgnesApiKeys(config.AGNES_API_KEYS)
              .length > 0;
            if (hasAgnes) {
              billingMode = "fallback";
              allowedProviders = ["agnes"];
            } else {
              return openAiError(
                c,
                402,
                "The AI allowance for this billing period is exhausted",
                "ai_allowance_exhausted",
              );
            }
          }
        }
      }
    }

    const releaseAnyReservation = async () => {
      if (reserved && meter) await meter.releaseAi(authorizationId);
      if (cashReserved && meter?.releaseAiCash) {
        await meter.releaseAiCash(authorizationId);
      }
    };

    try {
      const cfBinding = c.env?.AI;
      const cfModel = config.CLOUDFLARE_AI_DEFAULT_MODEL?.trim() ||
        DEFAULT_CLOUDFLARE_AI_MODEL;
      const cfToken = config.CLOUDFLARE_AI_API_TOKEN?.trim() ||
        config.CLOUDFLARE_API_TOKEN?.trim();
      const configuration = JSON.stringify([
        config.AGNES_API_KEYS,
        config.AGNES_DEFAULT_MODEL,
        config.DEEPSEEK_API_KEYS,
        config.DEEPSEEK_DEFAULT_MODEL,
        Boolean(cfBinding),
        config.CLOUDFLARE_ACCOUNT_ID,
        cfToken,
        cfModel,
      ]);
      if (!client || clientConfiguration !== configuration) {
        client = new AiProviderClient({
          agnesKeys: parseOptionalAgnesApiKeys(config.AGNES_API_KEYS),
          agnesModel: model,
          deepSeekKeys: parseDeepSeekApiKeys(config.DEEPSEEK_API_KEYS),
          deepSeekModel: config.DEEPSEEK_DEFAULT_MODEL?.trim() ||
            DEFAULT_DEEPSEEK_MODEL,
          cloudflare: cfBinding || (config.CLOUDFLARE_ACCOUNT_ID && cfToken)
            ? {
              binding: cfBinding,
              accountId: config.CLOUDFLARE_ACCOUNT_ID,
              apiToken: cfToken,
              model: cfModel,
            }
            : undefined,
          fetcher,
        });
        clientConfiguration = configuration;
      }
      const dispatched = await client.chatCompletionsWithMeta(
        parsed.body,
        c.req.raw.signal,
        allowedProviders ? undefined : providerOverride,
        allowedProviders,
      );
      const upstream = dispatched.response;
      if (!upstream.ok) {
        await releaseAnyReservation();
        await recordSettledAudit({
          provider: dispatched.provider,
          model: dispatched.model,
          outcome: "failed",
          statusClass: upstream.status >= 500 ? "5xx" : "4xx",
          failureCode: "upstream_rejected",
        });
      } else if ((reserved || cashReserved) && meter) {
        const multiplier = aiModelUnitMultiplier(
          dispatched.provider,
          dispatched.model,
        );
        const usageResponse = upstream.clone();
        const settle = async () => {
          const measured = parseAiUsage(
            usageResponse.headers.get("content-type"),
            await usageResponse.text(),
          );
          if (!measured) {
            await releaseAnyReservation();
            throw new Error(
              `AI provider (${dispatched.provider}) response did not include token usage`,
            );
          }
          if (cashReserved && meter.settleAiCash) {
            const settlement = await meter.settleAiCash(
              authorizationId,
              measured.usageId ?? authorizationId,
              measured.usage,
            );
            return {
              usage: measured.usage,
              billedUnits: settlement.weightedUnits,
            };
          }
          const settlement = await meter.settleAi(
            authorizationId,
            measured.usageId ?? authorizationId,
            measured.usage,
            multiplier,
          );
          return {
            usage: measured.usage,
            billedUnits: settlement.weightedUnits,
          };
        };
        if (parsed.stream) {
          const work = settle().then(({ usage, billedUnits }) =>
            recordSettledAudit({
              provider: dispatched.provider,
              model: dispatched.model,
              outcome: "succeeded",
              statusClass: "2xx",
              promptTokens: usage.promptTokens,
              cachedPromptTokens: usage.cachedPromptTokens,
              completionTokens: usage.completionTokens,
              billedUnits,
            })
          ).catch((error) => {
            console.error("AI usage settlement or audit failed", {
              requestId: authorizationId,
              provider: dispatched.provider,
              errorName: error instanceof Error ? error.name : "UnknownError",
            });
          });
          const waitUntil = c.get("waitUntil");
          if (waitUntil) waitUntil(work);
          else await work;
        } else {
          const { usage, billedUnits } = await settle();
          await recordSettledAudit({
            provider: dispatched.provider,
            model: dispatched.model,
            outcome: "succeeded",
            statusClass: "2xx",
            promptTokens: usage.promptTokens,
            cachedPromptTokens: usage.cachedPromptTokens,
            completionTokens: usage.completionTokens,
            billedUnits,
          });
        }
      } else {
        await recordSettledAudit({
          provider: dispatched.provider,
          model: dispatched.model,
          outcome: "succeeded",
          statusClass: "2xx",
        });
      }
      const response = proxyResponse(upstream);
      response.headers.set("cache-control", "no-store");
      response.headers.set("x-xmcl-ai-provider", dispatched.provider);
      response.headers.set("x-xmcl-ai-model", dispatched.model);
      response.headers.set("x-xmcl-ai-billing-mode", billingMode);
      return response;
    } catch (error) {
      if (error instanceof AgnesConfigurationError) {
        await releaseAnyReservation();
        await recordSettledAudit({
          outcome: "failed",
          statusClass: "5xx",
          failureCode: "provider_unavailable",
        });
        return openAiError(
          c,
          503,
          "AI service is not configured",
          "ai_service_not_configured",
        );
      }
      if (error instanceof AgnesUpstreamError) {
        await releaseAnyReservation();
        await recordSettledAudit({
          provider: error.provider,
          outcome: "failed",
          statusClass: "5xx",
          failureCode: "provider_unavailable",
        });
        console.error("AI provider request failed", {
          requestId: requestId(c),
          provider: error.provider,
          causeName: error.causeName,
        });
        return openAiError(
          c,
          502,
          "AI provider is unavailable",
          "ai_provider_unavailable",
        );
      }
      await recordSettledAudit({
        outcome: "failed",
        statusClass: "5xx",
        failureCode: "accounting_failed",
      });
      throw error;
    }
  });

  return app;
}

export default createChatCompletionsRoutes();
