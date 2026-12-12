import {
  DEDICATED_V1_REGION_SPECS,
  type DedicatedRentalV1Service,
  type DedicatedV1AllocationRecord,
  parseDedicatedV1RegionProfiles,
} from "./dedicatedRentalV1.ts";
import type {
  DedicatedV1Orchestrator,
  DedicatedV1RuntimeDeps,
  DedicatedV1RuntimeEnv,
} from "./dedicatedV1Orchestrator.ts";
import type { DedicatedComputeProvider } from "./dedicatedComputeProvider.ts";

export interface DedicatedV1SweepOptions {
  /** Max time an allocation may stay in creating/bootstrapping/enrolled without reaching ready before forced cleanup (default: 15 min). */
  startupTimeoutMs?: number;
  /** Max time an allocation may stay stuck in `stopping` before emergency force-release (default: 30 min). */
  stoppingTimeoutMs?: number;
  /** Hard maximum lifetime for any `ready` allocation before system stop is requested (default: 24 hours). */
  maxAllocationTtlMs?: number;
  /** Grace period after leaseExpiresAt before marking allocation stop (default: 0 ms). */
  leaseExpiryGraceMs?: number;
  /** Minimum age before an untracked `xmcl-d1-*` LightNode VM is reaped as an orphan (default: 0 = reap immediately when absent from DB). */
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
 * 4. Stuck pre-ready allocations (`creating` / `bootstrapping` / `enrolled`, never
 *    reached `ready` and no world mutations) past `startupTimeoutMs` -> force-releases
 *    VM and refunds 100% of reservation.
 * 5. Untracked orphan LightNode VMs matching `xmcl-d1-` prefix that do not correspond
 *    to any non-terminal allocation in Mongo -> releases them to stop runaway billing.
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

  // Reap untracked orphan compute instances strictly matching our Dedicated v1 prefix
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

      if (provider.kind === "azure-aci") {
        try {
          const instances = await provider.listInstances("*");
          for (const inst of instances) {
            if (!inst.name.startsWith(orphanPrefix)) continue;
            if (knownIds.has(inst.id) || knownNames.has(inst.name)) continue;
            if (inst.status === "DELETING" || inst.pendingStatus === "DELETING") {
              continue;
            }
            await provider.deleteInstance(inst.id, inst.regionCode);
            result.reapedOrphanInstances.push(inst.id);
          }
        } catch (err) {
          result.errors.push({
            target: "orphan:azure-aci/*",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        const regionZones = new Map<
          string,
          { regionCode: string; zoneCode: string }
        >();
        const profiles = parseDedicatedV1RegionProfiles(
          env.MOT_V1_LIGHTNODE_REGION_PROFILES_JSON,
        );
        const hasLegacyTaipei = !!(
          env.MOT_V1_LIGHTNODE_IMAGE_UUID &&
          env.MOT_V1_LIGHTNODE_FIREWALL_UUID &&
          env.MOT_V1_LIGHTNODE_SSH_KEY_UUID
        );
        for (const spec of DEDICATED_V1_REGION_SPECS) {
          const profile = profiles[spec.regionCode];
          if (profile?.enabled === false) continue;
          const enabledByProfile = !!profile;
          const enabledByLegacyTaipei =
            spec.regionCode === "cn-taiwan-2" && hasLegacyTaipei;
          if (!enabledByProfile && !enabledByLegacyTaipei) continue;
          regionZones.set(`${spec.regionCode}/${spec.zoneCode}`, {
            regionCode: spec.regionCode,
            zoneCode: spec.zoneCode,
          });
        }
        for (const alloc of active) {
          regionZones.set(`${alloc.offer.regionCode}/${alloc.offer.zoneCode}`, {
            regionCode: alloc.offer.regionCode,
            zoneCode: alloc.offer.zoneCode,
          });
        }

        for (const { regionCode, zoneCode } of regionZones.values()) {
          try {
            const instances = await provider.listInstances(regionCode, zoneCode);
            for (const inst of instances) {
              if (!inst.name.startsWith(orphanPrefix)) continue;
              if (knownIds.has(inst.id) || knownNames.has(inst.name)) continue;
              if (
                inst.status === "DELETING" || inst.pendingStatus === "DELETING"
              ) {
                continue;
              }
              await provider.deleteInstance(inst.id, regionCode);
              result.reapedOrphanInstances.push(inst.id);
            }
          } catch (err) {
            result.errors.push({
              target: `orphan:${regionCode}/${zoneCode}`,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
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
  if (alloc.stage === "saved") {
    await orchestrator.releaseAllocation(alloc.allocationId);
    result.releasedSaved.push(alloc.allocationId);
    return false;
  }

  if (alloc.stage === "releasing") {
    await orchestrator.reconcileAllocation(alloc.allocationId);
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
      // First reconcile in case LightNode created an instance whose create receipt was lost
      await orchestrator.reconcileAllocation(alloc.allocationId);
      await orchestrator.releaseAllocation(alloc.allocationId, {
        forceEmergency: true,
      });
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

  if (canAdvanceStartup && alloc.stage === "ready" && !alloc.ip) {
    const rec = await orchestrator.reconcileAllocation(alloc.allocationId);
    if ("ip" in rec && typeof rec.ip === "string" && rec.ip) {
      result.advancedStartups.push(alloc.allocationId);
    }
  }

  if (alloc.stage === "stopping") {
    const stopAnchorMs = Date.parse(alloc.stoppedAt || alloc.updatedAt);
    if (
      Number.isFinite(stopAnchorMs) &&
      nowMs - stopAnchorMs >= stoppingTimeoutMs
    ) {
      await orchestrator.releaseAllocation(alloc.allocationId, {
        forceEmergency: true,
      });
      result.quarantinedUnsaved.push(alloc.allocationId);
      result.forceReleasedStuckStopping.push(alloc.allocationId);
      return false;
    }
  }

  if (alloc.stage === "ready" && alloc.desiredState !== "stop") {
    const createdMs = Date.parse(alloc.createdAt);
    if (
      Number.isFinite(createdMs) &&
      nowMs - createdMs >= maxAllocationTtlMs
    ) {
      await service.requestStopBySystem(alloc.allocationId, "max_ttl_reached");
      await orchestrator.syncDnsDeleteForService(alloc.serviceId);
      result.maxTtlStops.push(alloc.allocationId);
      return false;
    }
  }

  const leaseMs = Date.parse(alloc.leaseExpiresAt);
  if (Number.isFinite(leaseMs) && nowMs >= leaseMs + leaseGraceMs) {
    if (alloc.stage === "ready" && alloc.desiredState !== "stop") {
      await service.requestStopBySystem(
        alloc.allocationId,
        "lease_expired_scheduled_stop",
      );
      await orchestrator.syncDnsDeleteForService(alloc.serviceId);
      result.expiredLeaseStops.push(alloc.allocationId);
      return false;
    }
    if (alloc.stage === "stopping") {
      // Within stoppingTimeoutMs: do not force-delete unsaved world yet; flag for recovery
      result.quarantinedUnsaved.push(alloc.allocationId);
    }
  }
  return false;
}
