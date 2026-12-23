import type {
  DedicatedRentalV1Service,
  DedicatedV1AllocationRecord,
} from "./dedicatedRentalV1.ts";
import { computeActualRuntimeSeconds } from "./dedicatedV1Orchestrator.ts";
import type {
  DedicatedV1Orchestrator,
  DedicatedV1RuntimeDeps,
  DedicatedV1RuntimeEnv,
} from "./dedicatedV1Orchestrator.ts";
import type { DedicatedComputeProvider } from "./dedicatedComputeProvider.ts";

export interface DedicatedV1SweepOptions {
  /** Stop stalled startups; only unused ones are eligible for immediate cleanup. */
  startupTimeoutMs?: number;
  /** Close usage and flag recovery without deleting the only world (default: 30 min). */
  stoppingTimeoutMs?: number;
  /** Hard maximum lifetime for any `ready` allocation before system stop is requested (default: 24 hours). */
  maxAllocationTtlMs?: number;
  /** Grace period after leaseExpiresAt before marking allocation stop (default: 0 ms). */
  leaseExpiryGraceMs?: number;
  /** Legacy name: enable orphan discovery only. A name prefix is not deletion authority. */
  reapUntrackedOrphans?: boolean;
  /** Allowed instance-name prefix for orphan reaping (strictly scoped to Dedicated v1 VMs). */
  orphanNamePrefix?: string;
  /** Max allocations advanced server-side (reconcile/bootstrap) per sweep tick (default: 4). */
  maxStartupAdvancesPerTick?: number;
  /** Threshold after VM reached STARTED before an unreachable SSH VM is replaced once (default: 3 min). */
  sshUnreachableReplaceMs?: number;
  /** Control plane origin used when bootstrapping server-side if MOT_V1_CONTROL_PLANE_URL is unset. */
  controlPlaneOrigin?: string;
  now?: () => Date;
}

export interface DedicatedV1SweepResult {
  examinedAllocations: number;
  expiredLeaseStops: string[];
  releasedSaved: string[];
  reconciledReleasing: string[];
  advancedStartups: string[];
  replacedBrokenVms: string[];
  cleanedStuckStartups: string[];
  reapedOrphanInstances: string[];
  unverifiedOrphans: string[];
  heartbeatStops: string[];
  quarantinedUnsaved: string[];
  forceReleasedStuckStopping: string[];
  maxTtlStops: string[];
  errors: Array<{ target: string; error: string }>;
}

/**
 * Scheduled sweeper for Dedicated Rental v1 (Slice 3 guardrail):
 *
 * 1. Expired funded lease on running/ready VM -> sets `desiredState="stop"` (NEVER
 *    deletes a live VM with unsaved world state; leaves save-and-release to the Agent
 *    or quarantines if save stalls).
 * 2. `saved` allocations -> triggers safe provider release & billing settlement so a
 *    dropped client after stop never leaks a cloud VM.
 * 3. `releasing` allocations -> reconciles with LightNode until absent, then finalizes
 *    billing & refunds unused reservation.
 * 4. Stuck pre-ready allocations: reconcile and fence before deleting an unused startup.
 * 5. Unknown instances: report only, even after a second DB read. Missing ownership
 *    metadata is NOT proof that the world is disposable.
 */
export async function runDedicatedV1ScheduledSweep(
  service: DedicatedRentalV1Service,
  orchestrator: DedicatedV1Orchestrator,
  env: DedicatedV1RuntimeEnv,
  deps: DedicatedV1RuntimeDeps = {},
  options: DedicatedV1SweepOptions = {},
): Promise<DedicatedV1SweepResult> {
  const now = options.now ?? (() => new Date());
  const nowMs = now().getTime();
  const startupTimeoutMs = options.startupTimeoutMs ?? 15 * 60_000;
  const stoppingTimeoutMs = options.stoppingTimeoutMs ?? 30 * 60_000;
  const maxAllocationTtlMs = options.maxAllocationTtlMs ?? 24 * 60 * 60_000;
  const leaseGraceMs = options.leaseExpiryGraceMs ?? 0;
  const orphanPrefix = options.orphanNamePrefix ?? "xmcl-d1-";
  const maxStartupAdvances = options.maxStartupAdvancesPerTick ?? 4;
  const sshUnreachableReplaceMs = options.sshUnreachableReplaceMs ?? 3 * 60_000;
  const controlPlaneOrigin = options.controlPlaneOrigin ??
    env.MOT_V1_CONTROL_PLANE_URL ?? "";

  const result: DedicatedV1SweepResult = {
    examinedAllocations: 0,
    expiredLeaseStops: [],
    releasedSaved: [],
    reconciledReleasing: [],
    advancedStartups: [],
    replacedBrokenVms: [],
    cleanedStuckStartups: [],
    reapedOrphanInstances: [],
    unverifiedOrphans: [],
    heartbeatStops: [],
    quarantinedUnsaved: [],
    forceReleasedStuckStopping: [],
    maxTtlStops: [],
    errors: [],
  };

  const active = await service.listNonTerminalAllocations();
  result.examinedAllocations = active.length;
  let startupAdvances = 0;

  for (const alloc of active) {
    try {
      const advanced = await sweepSingleAllocation(
        alloc,
        nowMs,
        startupTimeoutMs,
        stoppingTimeoutMs,
        maxAllocationTtlMs,
        leaseGraceMs,
        sshUnreachableReplaceMs,
        controlPlaneOrigin,
        startupAdvances < maxStartupAdvances,
        service,
        orchestrator,
        result,
      );
      if (advanced) startupAdvances++;
    } catch (err) {
      result.errors.push({
        target: alloc.allocationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Discovery only. Re-read after enumeration to avoid paging on a concurrent start.
  if (options.reapUntrackedOrphans !== false) {
    let provider: DedicatedComputeProvider | undefined;
    try {
      if (await orchestrator.hasProvisioningConfigured()) {
        provider = await orchestrator.getComputeProvider();
      }
    } catch {
      provider = undefined;
    }

    if (provider) {
      const remainingActive = await service.listNonTerminalAllocations();
      const knownIds = new Set(
        remainingActive.map((a) => a.instanceId).filter(Boolean),
      );
      const knownNames = new Set(remainingActive.map((a) => a.instanceName));

      try {
        const instances = provider.listOrphanCandidates
          ? await provider.listOrphanCandidates()
          : await provider.listInstances("*");
        const current = await service.listNonTerminalAllocations();
        for (const inst of instances) {
          if (!inst.name.startsWith(orphanPrefix)) continue;
          if (current.some((a) => a.instanceId === inst.id || a.instanceName === inst.name)) continue;
          if (knownIds.has(inst.id) || knownNames.has(inst.name)) continue;
          if (
            inst.status === "DELETING" || inst.pendingStatus === "DELETING"
          ) {
            continue;
          }
          result.unverifiedOrphans.push(inst.id);
        }
      } catch (err) {
        result.errors.push({
          target: `orphan:${provider.kind}/*`,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return result;
}

async function sweepSingleAllocation(
  alloc: DedicatedV1AllocationRecord,
  nowMs: number,
  startupTimeoutMs: number,
  stoppingTimeoutMs: number,
  maxAllocationTtlMs: number,
  leaseGraceMs: number,
  sshUnreachableReplaceMs: number,
  controlPlaneOrigin: string,
  canAdvanceStartup: boolean,
  service: DedicatedRentalV1Service,
  orchestrator: DedicatedV1Orchestrator,
  result: DedicatedV1SweepResult,
): Promise<boolean> {
  const neverEnrolled = alloc.enrollmentConsumed === false && !alloc.agentToken;
  if ((alloc.stage === "saved" || alloc.stage === "releasing") && alloc.savedRevisionId &&
    !alloc.usage.finalized && alloc.stoppedAt && nowMs - Date.parse(alloc.stoppedAt) >= stoppingTimeoutMs) {
    // A provider outage must not keep the customer's reservation locked forever.
    await service.finalizeAllocation({
      allocationId: alloc.allocationId,
      reachedReadiness: alloc.usage.reachedReadiness,
      actualSeconds: computeActualRuntimeSeconds(alloc.readyAt, alloc.stoppedAt),
      terminalStage: "close_usage",
    });
  }
  if (alloc.stage === "saved") {
    await orchestrator.releaseAllocation(alloc.allocationId);
    result.releasedSaved.push(alloc.allocationId);
    return false;
  }

  if (alloc.stage === "releasing") {
    if (alloc.releaseIntent || alloc.savedRevisionId) {
      await orchestrator.releaseAllocation(alloc.allocationId);
    } else {
      // Pre-migration forced deletion may be in flight. Do not reissue without save evidence.
      await service.requestStopBySystem(alloc.allocationId, "legacy_release_unverified", alloc);
      result.quarantinedUnsaved.push(alloc.allocationId);
    }
    result.reconciledReleasing.push(alloc.allocationId);
    return false;
  }

  if (
    (alloc.stage === "creating" ||
      alloc.stage === "bootstrapping" ||
      alloc.stage === "enrolled") &&
    !alloc.usage.reachedReadiness
  ) {
    const createdMs = Date.parse(alloc.createdAt);
    if (Number.isFinite(createdMs) && nowMs - createdMs >= startupTimeoutMs) {
      // Enrollment can race this scan: the transaction in beginRelease must recheck.
      if (!neverEnrolled) {
        await service.requestStopBySystem(alloc.allocationId, "startup_timeout", alloc);
        return false;
      }
      await orchestrator.reconcileAllocation(alloc.allocationId);
      await orchestrator.releaseAllocation(alloc.allocationId, { unusedStartup: true });
      result.cleanedStuckStartups.push(alloc.allocationId);
      return false;
    }

    // Server-side startup progression: reconcile `creating` -> `bootstrapping` and run
    // idempotent TOFU SSH bootstrap even if the user closed the launcher after Start.
    if (canAdvanceStartup && (alloc.stage === "creating" || alloc.stage === "bootstrapping")) {
      let currentStage: DedicatedV1AllocationRecord["stage"] = alloc.stage;
      let currentIp = alloc.ip;
      let providerStartedAt = alloc.providerStartedAt;
      if (currentStage === "creating") {
        const rec = await orchestrator.reconcileAllocation(alloc.allocationId);
        currentStage = rec.stage;
        if ("ip" in rec && typeof rec.ip === "string") {
          currentIp = rec.ip;
        }
        const refreshed = await service.getAllocationInternal(alloc.allocationId);
        providerStartedAt = refreshed?.providerStartedAt;
      }

      if (currentStage === "bootstrapping" && currentIp) {
        try {
          const bootRes = await orchestrator.bootstrapAllocation(
            alloc.allocationId,
            controlPlaneOrigin,
          );
          if (!("skipped" in bootRes && bootRes.skipped)) {
            result.advancedStartups.push(alloc.allocationId);
            return true;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const startedMs = providerStartedAt
            ? Date.parse(providerStartedAt)
            : NaN;
          if (
            Number.isFinite(startedMs) &&
            nowMs - startedMs >= sshUnreachableReplaceMs &&
            (alloc.vmReplacementCount ?? 0) < 1
          ) {
            const rep = await orchestrator.replaceBrokenBootstrappingVm({
              allocationId: alloc.allocationId,
              reason: `ssh_unreachable_replaced: ${msg}`,
            });
            if (rep.replaced) {
              result.replacedBrokenVms.push(alloc.allocationId);
              return true;
            }
          }
          result.errors.push({
            target: alloc.allocationId,
            error: msg,
          });
          return true;
        }
      }

      if (currentStage !== alloc.stage) {
        result.advancedStartups.push(alloc.allocationId);
        return true;
      }
    }
    if (canAdvanceStartup && alloc.stage === "enrolled" && !alloc.ip) {
      const rec = await orchestrator.reconcileAllocation(alloc.allocationId);
      if ("ip" in rec && typeof rec.ip === "string" && rec.ip) {
        result.advancedStartups.push(alloc.allocationId);
        return true;
      }
    }
    return false;
  }

  const leaseExpired = nowMs >= Date.parse(alloc.leaseExpiresAt) + leaseGraceMs;
  if (alloc.stage === "stopping") {
    if (!alloc.usage.reachedReadiness && !alloc.pendingUpload && !alloc.readyAt &&
      (neverEnrolled || alloc.startupFailed)) {
      if (!alloc.instanceId) await orchestrator.reconcileAllocation(alloc.allocationId);
      await orchestrator.releaseAllocation(alloc.allocationId, { unusedStartup: true });
      result.cleanedStuckStartups.push(alloc.allocationId);
      return false;
    }
    if (!alloc.stoppedAt) {
      await service.requestStopBySystem(alloc.allocationId, "legacy_stop", alloc);
      return false;
    }
    if (alloc.quarantinedAt || nowMs - Date.parse(alloc.stoppedAt) >= stoppingTimeoutMs) {
      if (!alloc.quarantinedAt) {
        await service.finalizeAllocation({
          allocationId: alloc.allocationId,
          reachedReadiness: alloc.usage.reachedReadiness,
          actualSeconds: computeActualRuntimeSeconds(alloc.readyAt, alloc.stoppedAt),
          terminalStage: "quarantine",
        });
      }
      result.quarantinedUnsaved.push(alloc.allocationId);
    } else if (leaseExpired) {
      result.quarantinedUnsaved.push(alloc.allocationId);
    }
    return false;
  }

  if (alloc.stage !== "ready") return false;
  const ttlExpired = nowMs - Date.parse(alloc.createdAt) >= maxAllocationTtlMs;
  const lost = nowMs - Date.parse(alloc.lastHeartbeatAt ?? alloc.readyAt ?? alloc.createdAt) >= 5 * 60_000;
  if (alloc.desiredState === "stop" || ttlExpired || leaseExpired || lost) {
    const reason = alloc.desiredState === "stop" ? "legacy_stop"
      : lost ? "heartbeat_lost" : ttlExpired ? "max_ttl_reached" : "lease_expired_scheduled_stop";
    const current = await service.requestStopBySystem(alloc.allocationId, reason, alloc);
    if (current.stage !== "stopping") return false;
    if (ttlExpired) result.maxTtlStops.push(alloc.allocationId);
    if (leaseExpired) result.expiredLeaseStops.push(alloc.allocationId);
    if (lost) result.heartbeatStops.push(alloc.allocationId);
    await orchestrator.syncDnsDeleteForService(alloc.serviceId, alloc.allocationId);
  } else if (canAdvanceStartup && !alloc.ip) {
    const rec = await orchestrator.reconcileAllocation(alloc.allocationId);
    if ("ip" in rec && typeof rec.ip === "string" && rec.ip) {
      result.advancedStartups.push(alloc.allocationId);
    }
  }
  return false;
}
