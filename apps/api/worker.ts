// deno-lint-ignore-file no-explicit-any
import { getTranslationEdgeCache } from "../../src/translationEdgeCache.ts";
import { runTranslationScheduledSweep, scheduledReason, type TranslationScheduledResult } from "../../src/translationScheduling.ts";
import { resolveTranslationStore } from "../../src/translationStore.ts";
import {
  createCloudflareApp,
  getCloudflareDb,
  withScheduledDb,
} from "../../src/cloudflare/runtime.ts";
import {
  observeWorkerRequest,
  workerErrorFields,
} from "../../src/cloudflare/observability.ts";
import type {
  ExecutionContext,
  ScheduledController,
} from "../../src/cloudflare/types.ts";
import {
  enforceConfiguredRuntimeEnvironment,
} from "../../src/runtimeEnvironment.ts";
import { isRetiredServicePath } from "../../src/realtime.ts";
import { MongoBillingStore } from "../../src/ledger.ts";
import { XmclPlusService } from "../../src/xmclPlus.ts";
import { createDedicatedRentalRuntime } from "../../src/dedicatedRuntime.ts";
import { runDedicatedV1ScheduledSweep } from "../../src/dedicatedV1Sweeper.ts";

import { enqueueLatest, latestCron } from "../../src/latestSync.ts";
import { latestWebhook } from "../../src/latestWebhook.ts";
export { LatestSyncObject } from "../../src/latestSync.ts";
export { AlertCooldownObject } from "../../src/cloudflare/alertCooldown.ts";
export { DpopReplayObject } from "../../src/cloudflare/dpopReplay.ts";

async function dispatchApiRequest(
  request: Request,
  env: any,
  ctx: ExecutionContext,
) {
  const envError = enforceConfiguredRuntimeEnvironment(env);
  if (envError) {
    return Response.json(
      { error: envError, message: "Worker environment configuration is invalid" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  if (new URL(request.url).pathname === "/hooks/github/latest") {
    return latestWebhook(request, env.LATEST_WEBHOOK_SECRET, (id) => enqueueLatest(env, id));
  }
  if (isRetiredServicePath(request)) {
    return new Response("This API path has been retired", { status: 410 });
  }
  return createCloudflareApp(env, "api").fetch(request, env, ctx);
}

export default {
  async fetch(
    request: Request,
    env: any,
    ctx: ExecutionContext,
  ): Promise<Response> {
    return observeWorkerRequest(
      request,
      () => dispatchApiRequest(request, env, ctx),
    );
  },

  queue(
    batch: {
      queue: string;
      messages: Array<{ id: string; ack(): void }>;
    },
    _env: any,
    _ctx: ExecutionContext,
  ): void {
    console.warn({
      event: "legacy_translation_queue.drained",
      queue: batch.queue,
      messageCount: batch.messages.length,
    });
    for (const message of batch.messages) {
      message.ack();
    }
  },

  scheduled(
    controller: ScheduledController,
    env: any,
    ctx: ExecutionContext,
  ): void {
    ctx.waitUntil(
      (async () => {
        try {
          const envError = enforceConfiguredRuntimeEnvironment(env);
          if (envError) {
            console.error({
              event: "worker.scheduled.invalid_environment",
              error: envError,
              scheduledTime: controller.scheduledTime,
              cron: controller.cron,
            });
            return;
          }
          ctx.waitUntil(latestCron(env));
          if (
            (env.TRANSLATION_DB || env.AZURE_TRANSLATION_TABLE_URL) &&
            env.AGNES_API_KEYS
          ) {
            let stage = "resolve";
            let counts: TranslationScheduledResult | undefined;
            try {
              const translationStore = resolveTranslationStore(env);
              if (!translationStore) {
                throw new Error("Translation store is not configured");
              }
              const translationResult = await runTranslationScheduledSweep(
                translationStore,
                env,
                {
                  onStage(next, result) { stage = next; counts = result; },
                  now: new Date(controller.scheduledTime),
                  edgeCache: getTranslationEdgeCache(
                    env.TRANSLATION_CACHE,
                  ),
                },
              );
              console.log({
                event: "translation.scheduled.completed",
                ...translationResult,
              });
            } catch (error) {
              console.error({
                event: "translation.scheduled.failed",
                stage, reason: scheduledReason(error), ...counts,
              });
            }
          }
          if (env.MONGO_CONNECION_STRING) {
            await withScheduledDb(await getCloudflareDb(env, (work) => ctx.waitUntil(work)), async (db) => {
              const billingStore = new MongoBillingStore(db);
              let plusFailed = false;
              try {
                const plusResult = await new XmclPlusService(
                  billingStore,
                  { currency: env.BILLING_CURRENCY ?? "USD" },
                ).renewDue(new Date(controller.scheduledTime));
                console.log({ event: "xmcl_plus.renewal.completed", ...plusResult });
              } catch (error) {
                plusFailed = true;
                console.error({ event: "xmcl_plus.renewal.failed", ...workerErrorFields(error) });
              }
              if (env.MOT_V1_ENABLED === "true") {
                const { service: dedicatedService, orchestrator: dedicatedOrch } =
                  createDedicatedRentalRuntime(billingStore, env, {
                    currency: env.BILLING_CURRENCY ?? "USD",
                  });
                try {
                  const renewalResult = await dedicatedService.renewDueServices(
                    new Date(controller.scheduledTime),
                  );
                  for (const reclaimed of renewalResult.reclaimedPastDue) {
                    if (reclaimed.hostname) {
                      await dedicatedOrch.syncDnsDeleteForService(
                        reclaimed.serviceId,
                      );
                    }
                  }
                  console.log({
                    event: "dedicated_v1.monthly_renewal.completed",
                    ...renewalResult,
                  });
                } catch (error) {
                  console.error({ event: "dedicated_v1.monthly_renewal.failed", ...workerErrorFields(error) });
                }
                try {
                  const sweepResult = await runDedicatedV1ScheduledSweep(
                    dedicatedService,
                    dedicatedOrch,
                    env,
                  );
                  if (sweepResult.quarantinedUnsaved.length || sweepResult.unverifiedOrphans.length ||
                    sweepResult.heartbeatStops.length || sweepResult.errors.length) {
                    console.error({
                      event: "dedicated_v1.scheduled_sweep.attention_required",
                      unsaved: sweepResult.quarantinedUnsaved.length,
                      unknownInstances: sweepResult.unverifiedOrphans.length,
                      heartbeatStops: sweepResult.heartbeatStops.length,
                      failures: sweepResult.errors.length,
                    });
                  }
                  console.log({
                    event: "dedicated_v1.scheduled_sweep.completed",
                    ...sweepResult,
                  });
                } catch (error) {
                  console.error({
                    event: "dedicated_v1.scheduled_sweep.failed",
                    ...workerErrorFields(error),
                  });
                }
              }
              if (plusFailed) throw new Error("Scheduled Plus renewal failed");
            });
          }
        } catch (error) {
          console.error({
            event: "worker.scheduled.exception",
            scheduledTime: controller.scheduledTime,
            cron: controller.cron,
            ...workerErrorFields(error),
          });
          const observed = new Error(
            `Scheduled Worker task failed; scheduledTime=${controller.scheduledTime}`,
          );
          observed.name = "ObservedScheduledWorkerError";
          throw observed;
        }
      })(),
    );
  },
};
