import assert from "node:assert/strict";
import {
  DedicatedRentalV1Service,
  type DedicatedV1AllocationRecord,
  type DedicatedV1ServiceRecord,
} from "./dedicated/service.ts";

function fixture() {
  const input = { agentToken: "synthetic", sizeBytes: 42, sha256: "b".repeat(64), blobPrefix: "test" };
  const alloc = {
    agentToken: input.agentToken, serviceId: "s", allocationId: "a", generation: 2,
    stage: "ready", usage: { finalized: false, reachedReadiness: true },
    offer: { maxStorageGiB: 10, regionCode: "test" },
  } as DedicatedV1AllocationRecord;
  const service = {
    serviceId: "s", activeAllocationId: "a", generation: 2,
    canonical: { revisionId: "original", generation: 1 },
  } as DedicatedV1ServiceRecord;
  const state = {
    dedicatedV1Services: new Map([["s", service]]),
    dedicatedV1Allocations: new Map([["a", alloc]]),
  };
  const run = async <T>(fn: (s: typeof state) => T) => await fn(state);
  const api = new DedicatedRentalV1Service({ read: run, transaction: run } as never);
  return { alloc, service, api, input };
}

Deno.test("snapshot CAS rejects stale ownership, changed pending target and terminal transitions", async () => {
  for (const change of ["active", "generation", "key", "region", "released", "failed", "finalized"]) {
    const { alloc, service, api, input } = fixture();
    const prep = await api.prepareAgentSnapshot(input);
    await assert.rejects(api.commitAgentSnapshot({
      ...input, ...prep,
      verifyBlobExact: async () => {
        if (change === "active") service.activeAllocationId = "other";
        if (change === "generation") service.generation++;
        if (change === "key") alloc.pendingUpload!.blobKey += "changed";
        if (change === "region") alloc.pendingUpload!.blobRegion = "other";
        if (change === "released" || change === "failed") alloc.stage = change;
        if (change === "finalized") alloc.usage.finalized = true;
        return true;
      },
    }));
    assert.equal(service.canonical?.revisionId, "original");
    assert.equal(alloc.savedRevisionId, undefined);
  }
});

Deno.test("snapshot prepare reuses pending and commit replay stays read-only after release", async () => {
  const { alloc, service, api, input } = fixture();
  alloc.stage = "enrolled";
  await assert.rejects(api.prepareAgentSnapshot(input));
  alloc.stage = "ready";
  await assert.rejects(api.prepareAgentSnapshot({ ...input, sizeBytes: 5000 * 2 ** 20 + 1 }));
  const prep = await api.prepareAgentSnapshot(input);
  assert.deepEqual(await api.prepareAgentSnapshot(input), prep);
  await assert.rejects(api.prepareAgentSnapshot({ ...input, sizeBytes: 43 }));
  const commit = { ...input, ...prep, verifyBlobExact: async () => true };
  const result = await api.commitAgentSnapshot(commit);
  assert.equal(service.previousCanonical?.revisionId, "original");
  assert.equal(service.canonical?.revisionId, prep.revisionId);
  const replay = { ...commit, verifyBlobExact: async () => assert.fail("must not verify") };
  assert.deepEqual(await api.commitAgentSnapshot(replay), result);
  alloc.stage = "released";
  service.activeAllocationId = "new";
  service.generation++;
  service.canonical = undefined;
  const before = structuredClone({ alloc, service });
  assert.deepEqual(await api.commitAgentSnapshot(replay), result);
  await assert.rejects(api.commitAgentSnapshot({ ...replay, sizeBytes: 43 }));
  assert.deepEqual({ alloc, service }, before);
});

Deno.test("quarantined recovery never replaces canonical or moves billing cutoff", async () => {
  for (const preset of [true, false]) {
    const { alloc, service, api, input } = fixture();
    alloc.stage = "stopping";
    alloc.stoppedAt = alloc.quarantinedAt = "2025-01-01T00:00:00.000Z";
    alloc.usage.finalized = true;
    alloc.recoveryOnly = preset;
    const prep = await api.prepareAgentSnapshot(input);
    assert.equal(prep.recoveryOnly, preset);
    const result = await api.commitAgentSnapshot({
      ...input, ...prep, recoveryOnly: false, stopReason: preset ? undefined : "process_exited",
      verifyBlobExact: async () => true,
    });
    assert("recoveryRevisionId" in result);
    assert.equal(result.recoveryRevisionId, prep.revisionId);
    assert.equal(service.canonical?.revisionId, "original");
    assert.equal(service.recoverySnapshot?.revisionId, prep.revisionId);
    assert.equal(service.saveStatus, "recovery_required");
    assert.equal(alloc.stoppedAt, alloc.quarantinedAt);
  }
});
