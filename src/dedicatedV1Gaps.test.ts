import assert from "node:assert/strict";
import { Hono } from "hono";
import { AccountError } from "./account.ts";
import { BillingService } from "./billing.ts";
import {
  DedicatedRentalV1Service,
  DEFAULT_DEDICATED_V1_OFFERS,
} from "./dedicatedRentalV1.ts";
import {
  computeDedicatedV1JvmXmx,
  DedicatedV1Orchestrator,
  type DedicatedV1RuntimeDeps,
  type DedicatedV1RuntimeEnv,
} from "./dedicatedV1Orchestrator.ts";
import { resolveDedicatedLoader } from "./dedicatedV1Modpack.ts";
import { runDedicatedV1ScheduledSweep } from "./dedicatedV1Sweeper.ts";
import { MemoryBillingStore } from "./ledger.ts";
import { createDedicatedRentalV1Routes } from "./routes/dedicatedRentalV1.ts";
import type { AppEnv } from "./types.ts";

function makeAuthResolver(accountId: string, scopes = ["account:read", "account:write"]) {
  return () =>
    Promise.resolve({
      sessions: {
        verify: () =>
          Promise.resolve({
            accountId,
            sessionId: "sess_test",
            scopes,
          }),
      },
    }) as never;
}

function makeEnv(): DedicatedV1RuntimeEnv {
  return {
    MOT_V1_ENABLED: "true",
    MOT_V1_AGENT_BLOB_KEY: "mot-v1/agent/xmcl-dedicated-agent",
    MOT_V1_AGENT_SHA256: "a".repeat(64),
    MOT_V1_SSH_PRIVATE_KEY: "-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----",
    MOT_V1_LIGHTNODE_IMAGE_UUID: "img_tpe",
    MOT_V1_LIGHTNODE_FIREWALL_UUID: "fw_tpe",
    MOT_V1_LIGHTNODE_SSH_KEY_UUID: "ssh_tpe",
    MOT_V1_CONTROL_PLANE_URL: "https://api-staging.xmcl.app",
    MOT_V1_DNS_BASE_DOMAIN: "play-staging.xmcl.app",
  };
}

async function fundAccount(
  billing: BillingService,
  accountId: string,
  amountMinor: number,
  key: string,
) {
  await billing.applyAdminOperation({
    operationId: key,
    action: "balance_adjust",
    accountId,
    amountMinor,
    reason: "test_funding",
  });
}

Deno.test("P0: rolling lease renewal extends lease on heartbeat and gracefully stops on insufficient balance", async () => {
  const store = new MemoryBillingStore();
  let nowMs = Date.parse("2026-04-15T10:00:00.000Z");
  const now = () => new Date(nowMs);
  const billing = new BillingService(store, { currency: "USD", rates: [], now });
  const svc = new DedicatedRentalV1Service(store, {
    currency: "USD",
    now,
    gracePeriodMs: 0,
  });

  // Use actual offer prices: monthlyBaseMinor + initial 2h reserve + 1h renewal
  const campOffer = DEFAULT_DEDICATED_V1_OFFERS.find((o) => o.offerId === "together-camp-tpe")!;
  await fundAccount(
    billing,
    "acc_lease",
    campOffer.monthlyBaseMinor + campOffer.hourlyMinor * 3,
    "topup_1",
  );

  const service = await svc.createService({
    accountId: "acc_lease",
    offerId: "together-camp-tpe",
    offerVersion: 1,
    idempotencyKey: "sub_1",
  });
  const alloc = await svc.startService({
    accountId: "acc_lease",
    serviceId: service.serviceId,
    idempotencyKey: "start_1",
  });
  await svc.recordCreateReceipt({
    allocationId: alloc.allocationId,
    instanceId: "ln_lease_1",
  });
  const fullAlloc = (await svc.getAllocationInternal(alloc.allocationId))!;
  const enrolled = await svc.enrollAgent({
    allocationId: alloc.allocationId,
    instanceId: "ln_lease_1",
    enrollmentToken: fullAlloc.enrollmentToken!,
  });
  await svc.markAgentReady(enrolled.agentToken);

  const initialLeaseMs = Date.parse(alloc.leaseExpiresAt);

  // Advance to 25 minutes before lease expiry (within 30m threshold) -> should auto-renew by +1h
  nowMs = initialLeaseMs - 25 * 60_000;
  const hb1 = await svc.agentHeartbeat(enrolled.agentToken);
  assert.equal(hb1.desiredState, "running");
  assert.equal(hb1.leaseExpiresAt, initialLeaseMs + 3600_000);

  // Advance to 20 minutes before new lease expiry -> insufficient balance -> graceful stop
  nowMs = hb1.leaseExpiresAt - 20 * 60_000;
  const hb2 = await svc.agentHeartbeat(enrolled.agentToken);
  assert.equal(hb2.desiredState, "stop");

  const afterStop = (await svc.getAllocationInternal(alloc.allocationId))!;
  assert.equal(afterStop.lastError, "insufficient_balance_lease_expired");
  assert.equal(afterStop.stage, "stopping");

  // Finalize with slight grace overrun (3h + 3m = 10980s) -> settles cleanly without 409 reservation_exhausted
  const fin = await svc.finalizeAllocation({
    allocationId: alloc.allocationId,
    reachedReadiness: true,
    actualSeconds: 10980,
    terminalStage: "released",
  });
  assert.equal(fin.allocation.stage, "released");
  assert.equal(fin.charged.amountMinor, campOffer.hourlyMinor * 3); // capped at reserved + available (0)
  const bal = await billing.balance("acc_lease");
  assert.equal(bal.reserved.amountMinor, 0);
  assert.equal(bal.available.amountMinor, 0);
});

Deno.test("P0: computeDedicatedV1JvmXmx scales 4G -> 2560M, 6G -> 4608M, 8G -> 6G, 16G -> 12G", () => {
  assert.equal(computeDedicatedV1JvmXmx(4), "2560M");
  assert.equal(computeDedicatedV1JvmXmx(6), "4608M");
  assert.equal(computeDedicatedV1JvmXmx(8), "6G");
  assert.equal(computeDedicatedV1JvmXmx(16), "12G");
  assert.equal(computeDedicatedV1JvmXmx(32), "12G");
});

Deno.test("P0: sweeper advances creating/bootstrapping server-side and replaces SSH-unreachable VM once", async () => {
  const store = new MemoryBillingStore();
  let nowMs = Date.parse("2026-04-15T10:00:00.000Z");
  const now = () => new Date(nowMs);
  const billing = new BillingService(store, { currency: "USD", rates: [], now });
  const svc = new DedicatedRentalV1Service(store, { currency: "USD", now });
  await fundAccount(billing, "acc_sweep", 5000, "topup_s");
  const service = await svc.createService({
    accountId: "acc_sweep",
    offerId: "together-camp-tpe",
    offerVersion: 1,
    idempotencyKey: "sub_s",
  });
  const alloc = await svc.startService({
    accountId: "acc_sweep",
    serviceId: service.serviceId,
    idempotencyKey: "start_s",
  });
  await svc.recordCreateReceipt({
    allocationId: alloc.allocationId,
    instanceId: "ln_broken_1",
  });

  let createdCount = 0;
  const releasedIds: string[] = [];
  let failSsh = true;
  const deps: DedicatedV1RuntimeDeps = {
    now,
    lightnode: {
      submitCreateInstance: () => {
        createdCount++;
        return Promise.resolve({
          instanceId: `ln_replaced_${createdCount}`,
          asyncTaskUUID: `task_${createdCount}`,
        });
      },
      getInstance: (id) =>
        Promise.resolve({
          id,
          name: alloc.instanceName,
          status: "STARTED",
          pendingStatus: "",
          address: id === "ln_broken_1" ? "203.0.113.10" : "203.0.113.11",
          regionCode: "cn-taiwan-2",
          zoneCode: "cn-taiwan-2a",
          cpu: 2,
          memoryGiB: 4,
          systemDiskGiB: 50,
          dataDiskGiB: 0,
        }),
      listInstances: () => Promise.resolve([]),
      submitReleaseInstance: (id) => {
        releasedIds.push(id);
        return Promise.resolve({ asyncTaskUUID: `del_${id}` });
      },
    },
    blob: {
      presign: (key) => Promise.resolve({ url: `https://blob.test/${key}` }),
      verifyExact: () => Promise.resolve(true),
    },
    sshBootstrap: () => {
      if (failSsh) {
        return Promise.reject(new Error("ECONNREFUSED port 22"));
      }
      return Promise.resolve({ fingerprint: "SHA256:testfp", stdout: "ok" });
    },
  };
  const env = makeEnv();
  const orch = new DedicatedV1Orchestrator(svc, env, deps);

  // Tick 1: reconciles creating -> bootstrapping, attempts SSH (fails, not yet past 3 min threshold)
  const r1 = await runDedicatedV1ScheduledSweep(svc, orch, env, deps, {
    now,
    reapUntrackedOrphans: false,
  });
  assert.equal(r1.replacedBrokenVms.length, 0);
  assert.equal(r1.errors.length, 1);

  // Advance 4 minutes past providerStartedAt -> SSH still fails -> triggers one-time VM replacement
  nowMs += 4 * 60_000;
  const r2 = await runDedicatedV1ScheduledSweep(svc, orch, env, deps, {
    now,
    reapUntrackedOrphans: false,
  });
  assert.deepEqual(r2.replacedBrokenVms, [alloc.allocationId]);
  assert.deepEqual(releasedIds, ["ln_broken_1"]);
  assert.equal(createdCount, 1);

  // Tick 3: new VM is reachable over SSH -> advances startup cleanly
  failSsh = false;
  nowMs += 30_000;
  const r3 = await runDedicatedV1ScheduledSweep(svc, orch, env, deps, {
    now,
    reapUntrackedOrphans: false,
  });
  assert.deepEqual(r3.advancedStartups, [alloc.allocationId]);
});

Deno.test("P1: console logs/commands, failure reporting, settings, world download/reset, cancel, quota, monthly renewal, paper/quilt", async () => {
  const store = new MemoryBillingStore();
  let nowMs = Date.parse("2026-04-15T10:00:00.000Z");
  const now = () => new Date(nowMs);
  const billing = new BillingService(store, { currency: "USD", rates: [], now });
  const svc = new DedicatedRentalV1Service(store, {
    currency: "USD",
    now,
    dnsBaseDomain: "play-staging.xmcl.app",
  });
  await fundAccount(billing, "acc_p1", 5000, "topup_p1");

  const deletedDns: string[] = [];
  const deps: DedicatedV1RuntimeDeps = {
    now,
    blob: {
      presign: (key) => Promise.resolve({ url: `https://blob.test/${key}?sig=ok` }),
      verifyExact: () => Promise.resolve(true),
    },
    dns: {
      upsertARecord: () => Promise.resolve(),
      deleteARecord: (hostname) => {
        deletedDns.push(hostname);
        return Promise.resolve();
      },
    },
  };

  const app = new Hono<AppEnv>();
  app.route("/", createDedicatedRentalV1Routes(svc, makeAuthResolver("acc_p1"), deps));

  // Create service with subdomain
  const createRes = await app.request("/v1/dedicated-rental/services", {
    method: "POST",
    headers: {
      authorization: "Bearer tok",
      "content-type": "application/json",
      "idempotency-key": "create_p1",
    },
    body: JSON.stringify({
      offerId: "together-camp-tpe",
      offerVersion: 1,
      name: "My Camp",
      subdomain: "my-camp",
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();

  // PATCH settings
  const patchRes = await app.request(`/v1/dedicated-rental/services/${created.serviceId}`, {
    method: "PATCH",
    headers: { authorization: "Bearer tok", "content-type": "application/json" },
    body: JSON.stringify({
      name: "Renamed Camp",
      idleAutoStopMinutes: 15,
      difficulty: "hard",
      pvp: false,
      whitelistEnabled: true,
    }),
  });
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json();
  assert.equal(patched.name, "Renamed Camp");
  assert.equal(patched.idleAutoStopMinutes, 15);
  assert.equal(patched.serverSettings.difficulty, "hard");
  assert.equal(patched.serverSettings.pvp, false);
  assert.equal(patched.serverSettings.whitelistEnabled, true);

  // Storage quota enforcement on lean bundle (> 2 GiB rejected)
  await assert.rejects(
    () =>
      svc.prepareServiceBundleUpload({
        accountId: "acc_p1",
        serviceId: created.serviceId,
        sha256: "b".repeat(64),
        sizeBytes: 3 * 1024 * 1024 * 1024,
        blobPrefix: "mot-v1",
      }),
    AccountError,
  );

  // Start, enroll, ready, console command & heartbeat telemetry
  const alloc = await svc.startService({
    accountId: "acc_p1",
    serviceId: created.serviceId,
    idempotencyKey: "start_p1",
  });
  await svc.recordCreateReceipt({ allocationId: alloc.allocationId, instanceId: "ln_p1" });
  const full = (await svc.getAllocationInternal(alloc.allocationId))!;
  const enrolled = await svc.enrollAgent({
    allocationId: alloc.allocationId,
    instanceId: "ln_p1",
    enrollmentToken: full.enrollmentToken!,
  });
  assert.equal(enrolled.idleAutoStopMinutes, 15);
  await svc.markAgentReady(enrolled.agentToken);

  // POST console command
  const cmdRes = await app.request(`/v1/dedicated-rental/services/${created.serviceId}/console`, {
    method: "POST",
    headers: { authorization: "Bearer tok", "content-type": "application/json" },
    body: JSON.stringify({ command: "say hello world" }),
  });
  assert.equal(cmdRes.status, 202);
  const queuedCmd = await cmdRes.json();
  assert.ok(queuedCmd.commandId);

  // Heartbeat delivers command & ingests console lines + players
  const hbRes = await app.request("/internal/dedicated-v1/heartbeat", {
    method: "POST",
    headers: {
      authorization: `Bearer ${enrolled.agentToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      consoleLines: ["[10:01:00] Steve joined the game"],
      onlinePlayers: 1,
      onlinePlayerNames: ["Steve"],
    }),
  });
  assert.equal(hbRes.status, 200);
  const hbJson = await hbRes.json();
  assert.equal(hbJson.pendingCommands.length, 1);
  assert.equal(hbJson.pendingCommands[0].command, "say hello world");

  // GET console
  const getConRes = await app.request(`/v1/dedicated-rental/services/${created.serviceId}/console`, {
    headers: { authorization: "Bearer tok" },
  });
  assert.equal(getConRes.status, 200);
  const conJson = await getConRes.json();
  assert.equal(conJson.onlinePlayers, 1);
  assert.deepEqual(conJson.onlinePlayerNames, ["Steve"]);
  assert.deepEqual(conJson.lines, ["[10:01:00] Steve joined the game"]);

  // Snapshot quota exceeded (> maxStorageGiB)
  const offer = DEFAULT_DEDICATED_V1_OFFERS.find((o) => o.offerId === "together-camp-tpe")!;
  await assert.rejects(
    () =>
      svc.prepareAgentSnapshot({
        agentToken: enrolled.agentToken,
        sha256: "c".repeat(64),
        sizeBytes: (offer.maxStorageGiB + 1) * 1024 * 1024 * 1024,
        blobPrefix: "mot-v1",
      }),
    AccountError,
  );

  // Commit valid snapshot & finalize so we can test world download, reset, and cancel
  const prepSnap = await svc.prepareAgentSnapshot({
    agentToken: enrolled.agentToken,
    sha256: "d".repeat(64),
    sizeBytes: 1024,
    blobPrefix: "mot-v1",
  });
  await svc.commitAgentSnapshot({
    agentToken: enrolled.agentToken,
    revisionId: prepSnap.revisionId,
    sha256: "d".repeat(64),
    sizeBytes: 1024,
    verifyBlobExact: () => Promise.resolve(true),
  });
  await svc.finalizeAllocation({
    allocationId: alloc.allocationId,
    reachedReadiness: true,
    actualSeconds: 600,
    terminalStage: "released",
  });

  // World download
  const dlRes = await app.request(`/v1/dedicated-rental/services/${created.serviceId}/world/download`, {
    headers: { authorization: "Bearer tok" },
  });
  assert.equal(dlRes.status, 200);
  const dlJson = await dlRes.json();
  assert.equal(dlJson.revisionId, prepSnap.revisionId);
  assert.ok(dlJson.url);

  // World reset
  const resetRes = await app.request(`/v1/dedicated-rental/services/${created.serviceId}/world/reset`, {
    method: "POST",
    headers: { authorization: "Bearer tok" },
  });
  assert.equal(resetRes.status, 200);
  const resetJson = await resetRes.json();
  assert.equal(resetJson.canonical, undefined);

  // Monthly renewal: advance 32 days -> renews idempotently
  nowMs += 32 * 24 * 3600 * 1000;
  const renew1 = await svc.renewDueServices(now());
  assert.deepEqual(renew1.renewed, [created.serviceId]);
  const renew2 = await svc.renewDueServices(now());
  assert.deepEqual(renew2.renewed, []);

  // Cancel service -> releases the name without scheduling DNS deletion
  const cancelRes = await app.request(`/v1/dedicated-rental/services/${created.serviceId}/cancel`, {
    method: "POST",
    headers: { authorization: "Bearer tok" },
  });
  assert.equal(cancelRes.status, 200);
  const cancelJson = await cancelRes.json();
  assert.equal(cancelJson.status, "cancelled");
  assert.deepEqual(deletedDns, []);
  // Paper & Quilt loader resolution
  const paper = await resolveDedicatedLoader(
    { minecraftVersion: "1.21.1", loaderKind: "paper" },
    {
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              builds: [
                {
                  build: 130,
                  downloads: {
                    application: { name: "paper-1.21.1-130.jar", sha256: "e".repeat(64) },
                  },
                },
              ],
            }),
            { status: 200 },
          ),
        ),
    },
  );
  assert.equal(paper.kind, "paper");
  assert.equal(paper.version, "130");

  const quilt = await resolveDedicatedLoader({
    minecraftVersion: "1.20.1",
    loaderKind: "quilt",
    loaderVersion: "0.26.4",
  });
  assert.equal(quilt.kind, "quilt");
  assert.equal(
    quilt.jarUrl,
    "https://meta.quiltmc.org/v3/versions/loader/1.20.1/0.26.4/server/jar",
  );
});

Deno.test("past_due auto-reclaim: holds subdomain during 14d window, clears on recovery, reclaims after 14d, skips when allocation active", async () => {
  const store = new MemoryBillingStore();
  let nowMs = Date.parse("2026-04-01T00:00:00.000Z");
  const now = () => new Date(nowMs);
  const billing = new BillingService(store, { currency: "USD", rates: [], now });
  const svc = new DedicatedRentalV1Service(store, {
    currency: "USD",
    now,
    dnsBaseDomain: "play-staging.xmcl.app",
    gracePeriodMs: 0,
  });

  const offer = DEFAULT_DEDICATED_V1_OFFERS.find((o) => o.offerId === "together-camp-tpe")!;

  // 1) Service A: enters past_due on missed monthly renewal, holds subdomain during 14-day window,
  //    then recovers before 14 days (clears pastDueSince and returns to active).
  await fundAccount(billing, "acc_a", offer.monthlyBaseMinor, "fund_a_1");
  const svcA = await svc.createService({
    accountId: "acc_a",
    offerId: offer.offerId,
    offerVersion: 1,
    subdomain: "alpha-camp",
    idempotencyKey: "create_a",
  });

  // Advance past 1st month (May 2) with 0 balance -> enters past_due & records pastDueSince
  nowMs = Date.parse("2026-05-02T00:00:00.000Z");
  const r1 = await svc.renewDueServices(now());
  assert.deepEqual(r1.markedPastDue, [svcA.serviceId]);
  assert.deepEqual(r1.reclaimedPastDue, []);
  const aPastDue = await svc.getService("acc_a", svcA.serviceId);
  assert.equal(aPastDue.service.status, "past_due");
  assert.equal(aPastDue.service.pastDueSince, "2026-05-02T00:00:00.000Z");

  // During the 14-day window (day 13), subdomain is still held and another user cannot claim it
  nowMs = Date.parse("2026-05-15T00:00:00.000Z");
  const r2 = await svc.renewDueServices(now());
  assert.deepEqual(r2.reclaimedPastDue, []);
  await fundAccount(billing, "acc_b", offer.monthlyBaseMinor, "fund_b_1");
  await assert.rejects(
    () =>
      svc.createService({
        accountId: "acc_b",
        offerId: offer.offerId,
        offerVersion: 1,
        subdomain: "alpha-camp",
        idempotencyKey: "steal_a_early",
      }),
    (err: unknown) => err instanceof AccountError && err.code === "subdomain_taken",
  );

  // Paying/recovering before 14 days clears pastDueSince and returns to active
  await fundAccount(billing, "acc_a", offer.monthlyBaseMinor * 2, "fund_a_recover");
  const recovered = await svc.recoverGraceOrPastDue("acc_a", now());
  assert.deepEqual(recovered.renewedServices, [svcA.serviceId]);
  const aRecovered = await svc.getService("acc_a", svcA.serviceId);
  assert.equal(aRecovered.service.status, "active");
  assert.equal(aRecovered.service.pastDueSince, undefined);

  // 2) Service B: enters past_due and stays unpaid for 14 days (no active allocation) -> auto-reclaimed
  //    acc_b currently has exactly 1x monthlyBaseMinor, so creating svcB leaves 0 balance for renewal.
  const svcB = await svc.createService({
    accountId: "acc_b",
    offerId: offer.offerId,
    offerVersion: 1,
    subdomain: "beta-camp",
    idempotencyKey: "create_b",
  });

  // Advance past svcB's period end (June 16) -> enters past_due
  nowMs = Date.parse("2026-06-16T00:00:00.000Z");
  const rB1 = await svc.renewDueServices(now());
  assert.ok(rB1.markedPastDue.includes(svcB.serviceId));
  assert.deepEqual(rB1.reclaimedPastDue, []);

  // Advance 14 days (June 30) -> transitions to cancelled, returned in reclaimedPastDue, subdomain freed
  nowMs = Date.parse("2026-06-30T00:00:00.000Z");
  const rB2 = await svc.renewDueServices(now());
  assert.deepEqual(rB2.reclaimedPastDue, [
    {
      serviceId: svcB.serviceId,
      hostname: "beta-camp.play-staging.xmcl.app",
    },
  ]);
  const bCancelled = await svc.getService("acc_b", svcB.serviceId);
  assert.equal(bCancelled.service.status, "cancelled");

  // Another user can immediately claim the same subdomain
  await fundAccount(billing, "acc_c", offer.monthlyBaseMinor, "fund_c_1");
  const svcC = await svc.createService({
    accountId: "acc_c",
    offerId: offer.offerId,
    offerVersion: 1,
    subdomain: "beta-camp",
    idempotencyKey: "claim_beta_by_c",
  });
  assert.equal(svcC.subdomain, "beta-camp");
  assert.equal(svcC.status, "active");

  // 3) Service D: past_due >= 14 days with a non-terminal allocation active -> must NOT cancel prematurely
  await fundAccount(
    billing,
    "acc_d",
    offer.monthlyBaseMinor + offer.hourlyMinor * 2,
    "fund_d_1",
  );
  const svcD = await svc.createService({
    accountId: "acc_d",
    offerId: offer.offerId,
    offerVersion: 1,
    subdomain: "delta-camp",
    idempotencyKey: "create_d",
  });
  await svc.startService({
    accountId: "acc_d",
    serviceId: svcD.serviceId,
    idempotencyKey: "start_d",
  });

  // Advance past svcD's period end (Aug 1) -> enters past_due
  nowMs = Date.parse("2026-08-01T00:00:00.000Z");
  const rD1 = await svc.renewDueServices(now());
  assert.ok(rD1.markedPastDue.includes(svcD.serviceId));

  // Advance 20 days (Aug 21) while allocation is still non-terminal -> must NOT reclaim
  nowMs = Date.parse("2026-08-21T00:00:00.000Z");
  const rD2 = await svc.renewDueServices(now());
  assert.equal(
    rD2.reclaimedPastDue.some((x) => x.serviceId === svcD.serviceId),
    false,
  );
  const dStillPastDue = await svc.getService("acc_d", svcD.serviceId);
  assert.equal(dStillPastDue.service.status, "past_due");
});

Deno.test("first and repeated cancellation never delete DNS after hostname release", async () => {
  const store = new MemoryBillingStore();
  let nowMs = Date.parse("2026-04-15T10:00:00.000Z");
  const now = () => new Date(nowMs);
  const billing = new BillingService(store, { currency: "USD", rates: [], now });
  const svc = new DedicatedRentalV1Service(store, {
    currency: "USD",
    now,
    dnsBaseDomain: "play-staging.xmcl.app",
  });
  await fundAccount(billing, "acc_p1", 5000, "topup_p1");

  const deletedDns: string[] = [];
  const deps: DedicatedV1RuntimeDeps = {
    now,
    blob: {
      presign: (key) => Promise.resolve({ url: `https://blob.test/${key}?sig=ok` }),
      verifyExact: () => Promise.resolve(true),
    },
    dns: {
      upsertARecord: () => Promise.resolve(),
      deleteARecord: (hostname) => {
        deletedDns.push(hostname);
        return Promise.resolve();
      },
    },
  };

  const app = new Hono<AppEnv>();
  app.route("/", createDedicatedRentalV1Routes(svc, makeAuthResolver("acc_p1"), deps));

  // Create service with subdomain
  const createRes = await app.request("/v1/dedicated-rental/services", {
    method: "POST",
    headers: {
      authorization: "Bearer tok",
      "content-type": "application/json",
      "idempotency-key": "create_p1",
    },
    body: JSON.stringify({
      offerId: "together-camp-tpe",
      offerVersion: 1,
      name: "My Camp",
      subdomain: "my-camp",
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();

  // Cancel service -> releases the name without scheduling DNS deletion
  const cancelRes = await app.request(`/v1/dedicated-rental/services/${created.serviceId}/cancel`, {
    method: "POST",
    headers: { authorization: "Bearer tok" },
  });
  assert.equal(cancelRes.status, 200);
  const cancelJson = await cancelRes.json();
  assert.equal(cancelJson.status, "cancelled");
  assert.deepEqual(deletedDns, []);
  nowMs += 1000;
  const replacement = await app.request("/v1/dedicated-rental/services", {
    method: "POST",
    headers: {
      authorization: "Bearer tok",
      "content-type": "application/json",
      "idempotency-key": "reuse_p1",
    },
    body: JSON.stringify({
      offerId: "together-camp-tpe", offerVersion: 1,
      name: "Replacement", subdomain: "my-camp",
    }),
  });
  assert.equal(replacement.status, 201);
  assert.notEqual((await replacement.json()).serviceId, created.serviceId);
  const orch = new DedicatedV1Orchestrator(svc, {} as DedicatedV1RuntimeEnv, deps);
  await orch.syncDnsDeleteForService(created.serviceId);
  await orch.syncDnsDeleteForService(created.serviceId, "stale-allocation");
  const retry = await app.request(`/v1/dedicated-rental/services/${created.serviceId}/cancel`, {
    method: "POST",
    headers: { authorization: "Bearer tok" },
  });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).updatedAt, cancelJson.updatedAt);
  assert.deepEqual(deletedDns, []);
});
