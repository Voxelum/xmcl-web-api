import {
  assertEquals,
  assertExists,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { MemoryBillingStore } from "./ledger.ts";
import { BillingService } from "./billing.ts";
import { DedicatedRentalV1Service } from "./dedicatedRentalV1.ts";
import {
  DedicatedV1Orchestrator,
  type DedicatedV1RuntimeDeps,
  type DedicatedV1RuntimeEnv,
} from "./dedicatedV1Orchestrator.ts";
import { runDedicatedV1ScheduledSweep } from "./dedicatedV1Sweeper.ts";
import {
  AzureAciComputeProvider,
  sanitizeAciContainerGroupName,
} from "./azureAci.ts";
import type { DedicatedV1DnsProvider } from "./cloudflareDns.ts";

interface FakeAciGroup {
  name: string;
  location: string;
  provisioningState: string;
  instanceViewState: string;
  ip?: string;
  mcPort: number;
  secureEnv: Record<string, string>;
  tags: Record<string, string>;
}

function createMockAzureArmFetch(groups: Map<string, FakeAciGroup>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    // Match single container group: .../containerGroups/{name}?api-version=...
    const singleMatch = url.match(
      /\/providers\/Microsoft\.ContainerInstance\/containerGroups\/([^/?]+)/,
    );
    if (singleMatch) {
      const name = decodeURIComponent(singleMatch[1]);
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          location?: string;
          tags?: Record<string, string>;
          properties?: {
            containers?: Array<{
              properties?: {
                environmentVariables?: Array<{
                  name: string;
                  value?: string;
                  secureValue?: string;
                }>;
                ports?: Array<{ port: number }>;
              };
            }>;
          };
        };
        const envList =
          body.properties?.containers?.[0]?.properties?.environmentVariables ?? [];
        const secureEnv: Record<string, string> = {};
        for (const item of envList) {
          if (item.secureValue !== undefined) {
            secureEnv[item.name] = item.secureValue;
          }
        }
        const mcPort = body.properties?.containers?.[0]?.properties?.ports?.[0]
          ?.port ?? 25565;
        const group: FakeAciGroup = {
          name,
          location: body.location ?? "taiwannorth",
          provisioningState: "Creating",
          instanceViewState: "Pending",
          mcPort,
          secureEnv,
          tags: body.tags ?? {},
        };
        groups.set(name, group);
        return new Response(
          JSON.stringify({
            id: `/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.ContainerInstance/containerGroups/${name}`,
            name,
            location: group.location,
            tags: group.tags,
            properties: {
              provisioningState: group.provisioningState,
              instanceView: { state: group.instanceViewState },
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }

      if (method === "GET") {
        const group = groups.get(name);
        if (!group) {
          return new Response(
            JSON.stringify({ error: { code: "ResourceNotFound" } }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: `/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.ContainerInstance/containerGroups/${name}`,
            name: group.name,
            location: group.location,
            tags: group.tags,
            properties: {
              provisioningState: group.provisioningState,
              instanceView: { state: group.instanceViewState },
              ...(group.ip
                ? {
                  ipAddress: {
                    ip: group.ip,
                    type: "Public",
                    ports: [{ protocol: "TCP", port: group.mcPort }],
                  },
                }
                : {}),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (method === "DELETE") {
        const existed = groups.delete(name);
        return new Response(null, { status: existed ? 200 : 404 });
      }
    }

    // Match list container groups in resource group
    if (
      method === "GET" &&
      url.includes("/providers/Microsoft.ContainerInstance/containerGroups?")
    ) {
      const value = Array.from(groups.values()).map((group) => ({
        id: `/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.ContainerInstance/containerGroups/${group.name}`,
        name: group.name,
        location: group.location,
        tags: group.tags,
        properties: {
          provisioningState: group.provisioningState,
          instanceView: { state: group.instanceViewState },
          ...(group.ip
            ? {
              ipAddress: {
                ip: group.ip,
                type: "Public",
                ports: [{ protocol: "TCP", port: group.mcPort }],
              },
            }
            : {}),
        },
      }));
      return new Response(JSON.stringify({ value }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
}

Deno.test("DedicatedV1 Azure ACI container-env end-to-end lifecycle & orphan sweeper", async () => {
  const store = new MemoryBillingStore();
  let nowMs = Date.parse("2026-06-01T00:00:00.000Z");
  const now = () => new Date(nowMs);

  const billing = new BillingService(store, {
    currency: "USD",
    rates: [],
    now,
  });
  const service = new DedicatedRentalV1Service(store, {
    currency: "USD",
    dnsBaseDomain: "staging.xmcl.app",
    now,
  });

  // Top up $50.00
  await billing.applyAdminOperation({
    operationId: "topup_aci_1",
    action: "balance_adjust",
    accountId: "acct_aci_1",
    amountMinor: 5000,
    reason: "test",
  });

  // Subscribe to a default catalog offer (now Azure ACI Option A)
  const sub = await service.createService({
    accountId: "acct_aci_1",
    offerId: "together-camp-tpe",
    offerVersion: 1,
    name: "Azure Camp",
    subdomain: "azure-camp",
    idempotencyKey: "sub_aci_1",
  });
  assertEquals(sub.offer.provider, "azure-aci");
  assertEquals(sub.hostname, "azure-camp.staging.xmcl.app");

  const groups = new Map<string, FakeAciGroup>();
  const mockFetch = createMockAzureArmFetch(groups);
  const dnsEvents: string[] = [];
  const dns: DedicatedV1DnsProvider = {
    upsertARecord: async (hostname, ip) => {
      dnsEvents.push(`upsert:${hostname}=${ip}`);
    },
    deleteARecord: async (hostname) => {
      dnsEvents.push(`delete:${hostname}`);
      throw new Error("ambiguous DNS failure");
    },
  };
  let sshCalls = 0;

  const env: DedicatedV1RuntimeEnv = {
    MOT_V1_ENABLED: "true",
    MOT_V1_COMPUTE_PROVIDER: "azure-aci",
    MOT_V1_AZURE_SUBSCRIPTION_ID: "sub-1",
    MOT_V1_AZURE_RESOURCE_GROUP: "rg-1",
    MOT_V1_AZURE_ACCESS_TOKEN: "static-arm-token",
    MOT_V1_AZURE_CONTAINER_IMAGE: "ghcr.io/voxelum/xmcl-dedicated-agent:latest",
    MOT_V1_CONTROL_PLANE_URL: "https://api-staging.xmcl.app",
  };
  const deps: DedicatedV1RuntimeDeps = {
    fetchImpl: mockFetch,
    dns,
    now,
    blob: {
      presign: async (key, method) => ({
        url: `https://blob.example/${key}?m=${method}`,
      }),
      verifyExact: async () => true,
    },
    sshBootstrap: async () => {
      sshCalls++;
      throw new Error("SSH bootstrap must never be called for container-env");
    },
  };

  const orch = new DedicatedV1Orchestrator(service, env, deps);
  assertEquals(await orch.hasProvisioningConfigured(), true);
  const provider = await orch.getComputeProvider(sub.offer);
  assertEquals(provider instanceof AzureAciComputeProvider, true);
  assertEquals(provider.bootstrapMode, "container-env");

  // 1. Start + provision
  const alloc = await service.startService({
    accountId: "acct_aci_1",
    serviceId: sub.serviceId,
    idempotencyKey: "start_aci_1",
  });
  const receipt = await orch.provisionAllocation(
    alloc.allocationId,
    "https://api-staging.xmcl.app",
  );
  const expectedInstanceId = sanitizeAciContainerGroupName(alloc.instanceName);
  assertEquals(receipt.instanceId, expectedInstanceId);
  assertEquals(groups.size, 1);

  // Verify XMCL_AGENT_CONFIG_JSON was injected via secureValue with matching instanceId & enrollmentToken
  const createdGroup = groups.get(expectedInstanceId);
  assertExists(createdGroup);
  assertEquals(createdGroup.location, "taiwannorth");
  assertExists(createdGroup.secureEnv.XMCL_AGENT_CONFIG_JSON);
  const injectedConfig = JSON.parse(
    createdGroup.secureEnv.XMCL_AGENT_CONFIG_JSON,
  ) as {
    controlPlaneUrl: string;
    allocationId: string;
    instanceId: string;
    enrollmentToken: string;
    xmx: string;
    serverPort: number;
  };
  const internalAlloc = await service.getAllocationInternal(alloc.allocationId);
  assertExists(internalAlloc?.enrollmentToken);
  assertEquals(injectedConfig.controlPlaneUrl, "https://api-staging.xmcl.app");
  assertEquals(injectedConfig.allocationId, alloc.allocationId);
  assertEquals(injectedConfig.instanceId, expectedInstanceId);
  assertEquals(injectedConfig.enrollmentToken, internalAlloc.enrollmentToken);
  assertEquals(injectedConfig.xmx, "4608M");
  assertEquals(injectedConfig.serverPort, alloc.mcPort);

  // 2. Reconcile while CREATING -> stays creating
  const recCreating = await orch.reconcileAllocation(alloc.allocationId);
  assertEquals(recCreating.providerFound, true);
  assertEquals(recCreating.stage, "creating");

  // 3. Container becomes Running with public IP -> reconcile advances to bootstrapping & upserts DNS
  createdGroup.provisioningState = "Succeeded";
  createdGroup.instanceViewState = "Running";
  createdGroup.ip = "20.189.10.42";
  const recRunning = await orch.reconcileAllocation(alloc.allocationId);
  assertEquals(recRunning.stage, "bootstrapping");
  assertEquals(recRunning.ip, "20.189.10.42");
  assertEquals(dnsEvents, ["upsert:azure-camp.staging.xmcl.app=20.189.10.42"]);

  // 4. Bootstrap is a clean no-op for container-env (zero SSH calls)
  const boot = await orch.bootstrapAllocation(
    alloc.allocationId,
    "https://api-staging.xmcl.app",
  );
  assertEquals(boot.ok, true);
  assertEquals("skipped" in boot && boot.skipped, true);
  assertEquals(sshCalls, 0);

  // 5. Agent enrolls using injected config -> ready
  const enrolled = await orch.enrollAgent({
    allocationId: injectedConfig.allocationId,
    instanceId: injectedConfig.instanceId,
    enrollmentToken: injectedConfig.enrollmentToken,
  });
  assertExists(enrolled.agentToken);
  await service.markAgentReady(enrolled.agentToken);

  // Advance 20 minutes, stop, save snapshot, release
  nowMs += 20 * 60_000;
  await service.stopService({
    accountId: "acct_aci_1",
    serviceId: sub.serviceId,
    idempotencyKey: "stop_aci_1",
  });
  const sha = "a".repeat(64);
  const prep = await orch.prepareAgentSnapshot({
    agentToken: enrolled.agentToken,
    sha256: sha,
    sizeBytes: 2048,
  });
  await orch.commitAgentSnapshot({
    agentToken: enrolled.agentToken,
    revisionId: prep.revisionId,
    sha256: sha,
    sizeBytes: 2048,
  });

  // The DNS error must not mask a compute failure. Retrying compute must
  // not repeat a possibly still in-flight hostname-only DELETE.
  const failOnce = new DedicatedV1Orchestrator(service, env, {
    ...deps,
    fetchImpl: (async (url, init) => {
      if (init?.method === "DELETE") throw new Error("compute unavailable");
      return await mockFetch(url, init);
    }) as typeof fetch,
  });
  await assertRejects(() => failOnce.releaseAllocation(alloc.allocationId), Error, "compute unavailable");
  assertEquals(groups.size, 1);
  const rel = await orch.releaseAllocation(alloc.allocationId);
  assertEquals(rel.confirmedAbsent, true);
  assertEquals(rel.stage, "released");
  assertEquals(groups.size, 0);
  assertEquals(dnsEvents, [
    "upsert:azure-camp.staging.xmcl.app=20.189.10.42",
    "delete:azure-camp.staging.xmcl.app",
  ]);
  assertEquals(sshCalls, 0);

  await service.cancelService({ accountId: "acct_aci_1", serviceId: sub.serviceId });
  await assertRejects(() => service.createService({
    accountId: "acct_aci_1", offerId: "together-camp-tpe", offerVersion: 1,
    name: "Another", subdomain: "azure-camp", idempotencyKey: "retry-reuse",
  }), Error, "subdomain_taken");

  // 6. Report unverified groups without assigning deletion rights based on the prefix.
  groups.set("xmcl-d1-orphan-999", {
    name: "xmcl-d1-orphan-999",
    location: "germanywestcentral",
    provisioningState: "Succeeded",
    instanceViewState: "Running",
    ip: "20.10.10.10",
    mcPort: 25565,
    secureEnv: {},
    tags: {},
  });
  groups.set("unrelated-service-1", {
    name: "unrelated-service-1",
    location: "taiwannorth",
    provisioningState: "Succeeded",
    instanceViewState: "Running",
    ip: "20.10.10.11",
    mcPort: 25565,
    secureEnv: {},
    tags: {},
  });

  const sweep = await runDedicatedV1ScheduledSweep(service, orch, env, deps, {
    now,
  });
  assertEquals(sweep.reapedOrphanInstances, []);
  assertEquals(sweep.unverifiedOrphans, ["xmcl-d1-orphan-999"]);
  assertEquals(groups.has("xmcl-d1-orphan-999"), true);
  assertEquals(groups.has("unrelated-service-1"), true);
});

Deno.test("Azure ACI self-enrollment without prior reconcile backfills IP and upserts DNS on enroll/ready and sweeper", async () => {
  const store = new MemoryBillingStore();
  let nowMs = Date.parse("2026-08-02T00:00:00.000Z");
  const now = () => new Date(nowMs);
  const billing = new BillingService(store, {
    currency: "USD",
    rates: [],
    now,
  });
  await billing.applyAdminOperation({
    operationId: "topup_fast_1",
    action: "balance_adjust",
    accountId: "acct_aci_fast",
    amountMinor: 5000,
    reason: "test",
  });

  const service = new DedicatedRentalV1Service(store, {
    currency: "USD",
    dnsBaseDomain: "play-staging.xmcl.app",
    now,
  });
  const sub = await service.createService({
    accountId: "acct_aci_fast",
    offerId: "together-camp-tpe",
    offerVersion: 1,
    name: "Fast Enroll",
    subdomain: "fast-aci",
    idempotencyKey: "sub_fast_1",
  });

  const groups = new Map<string, FakeAciGroup>();
  const mockFetch = createMockAzureArmFetch(groups);
  const dnsEvents: string[] = [];
  const dns: DedicatedV1DnsProvider = {
    upsertARecord: async (hostname, ip) => {
      dnsEvents.push(`upsert:${hostname}=${ip}`);
    },
    deleteARecord: async (hostname) => {
      dnsEvents.push(`delete:${hostname}`);
    },
  };

  const env: DedicatedV1RuntimeEnv = {
    MOT_V1_ENABLED: "true",
    MOT_V1_COMPUTE_PROVIDER: "azure-aci",
    MOT_V1_AZURE_SUBSCRIPTION_ID: "sub-1",
    MOT_V1_AZURE_RESOURCE_GROUP: "rg-1",
    MOT_V1_AZURE_ACCESS_TOKEN: "static-arm-token",
    MOT_V1_AZURE_CONTAINER_IMAGE: "ghcr.io/voxelum/xmcl-dedicated-agent:latest",
    MOT_V1_CONTROL_PLANE_URL: "https://api-staging.xmcl.app",
  };
  const deps: DedicatedV1RuntimeDeps = {
    fetchImpl: mockFetch,
    dns,
    now,
    blob: {
      presign: async (key, method) => ({
        url: `https://blob.example/${key}?m=${method}`,
      }),
      verifyExact: async () => true,
    },
  };
  const orch = new DedicatedV1Orchestrator(service, env, deps);

  // Start + provision (ARM PUT returns no IP initially)
  const alloc = await service.startService({
    accountId: "acct_aci_fast",
    serviceId: sub.serviceId,
    idempotencyKey: "start_fast_1",
  });
  const receipt = await orch.provisionAllocation(
    alloc.allocationId,
    "https://api-staging.xmcl.app",
  );
  const group = groups.get(receipt.instanceId)!;
  const injected = JSON.parse(group.secureEnv.XMCL_AGENT_CONFIG_JSON) as {
    allocationId: string;
    instanceId: string;
    enrollmentToken: string;
  };
  assertEquals(dnsEvents, []);

  // Container gets public IP and agent enrolls immediately WITHOUT reconcileAllocation()
  group.provisioningState = "Succeeded";
  group.instanceViewState = "Running";
  group.ip = "167.105.86.178";

  const enrolled = await orch.enrollAgent({
    allocationId: injected.allocationId,
    instanceId: injected.instanceId,
    enrollmentToken: injected.enrollmentToken,
  });
  const afterEnroll = await service.getAllocationInternal(alloc.allocationId);
  assertEquals(afterEnroll?.stage, "enrolled");
  assertEquals(afterEnroll?.ip, "167.105.86.178");
  assertEquals(dnsEvents, ["upsert:fast-aci.play-staging.xmcl.app=167.105.86.178"]);

  // markAgentReady when IP is already populated should not emit duplicate DNS upsert
  await orch.markAgentReady(enrolled.agentToken);
  assertEquals(dnsEvents, ["upsert:fast-aci.play-staging.xmcl.app=167.105.86.178"]);

  // Sweeper self-healing check: if IP was somehow still missing on ready, sweeper reconciles & upserts DNS
  await store.transaction((s) => {
    const a = s.dedicatedV1Allocations.get(alloc.allocationId)!;
    delete a.ip;
  });
  await runDedicatedV1ScheduledSweep(service, orch, env, deps, { now });
  const afterSweep = await service.getAllocationInternal(alloc.allocationId);
  assertEquals(afterSweep?.ip, "167.105.86.178");
  assertEquals(dnsEvents, [
    "upsert:fast-aci.play-staging.xmcl.app=167.105.86.178",
    "upsert:fast-aci.play-staging.xmcl.app=167.105.86.178",
  ]);
});

Deno.test("Per-region Azure Blob routing writes new snapshots/bundles to regional account while reading legacy snapshots from default account", async () => {
  const store = new MemoryBillingStore();
  let nowMs = Date.parse("2026-08-03T00:00:00.000Z");
  const now = () => new Date(nowMs);
  const billing = new BillingService(store, {
    currency: "USD",
    rates: [],
    now,
  });
  await billing.applyAdminOperation({
    operationId: "topup_blob_region_1",
    action: "balance_adjust",
    accountId: "acct_blob_region",
    amountMinor: 10_000,
    reason: "test",
  });
  const service = new DedicatedRentalV1Service(store, {
    currency: "USD",
    dnsBaseDomain: "play-staging.xmcl.app",
    now,
  });

  // Service in cn-taiwan-2 (has dedicated regional Blob configured)
  const twSvc = await service.createService({
    accountId: "acct_blob_region",
    offerId: "together-camp-tpe",
    offerVersion: 1,
    name: "TW World",
    idempotencyKey: "sub_tw_blob",
  });

  // Seed a legacy canonical snapshot without blobRegion (must still read from default account!)
  await store.transaction((s) => {
    const rec = s.dedicatedV1Services.get(twSvc.serviceId)!;
    rec.canonical = {
      revisionId: "rev_g1_legacy",
      allocationId: "dalloc_legacy",
      generation: 1,
      blobKey: "mot-v1-staging/worlds/legacy/rev_g1_legacy.tar.gz",
      sha256: "b".repeat(64),
      sizeBytes: 1024,
      committedAt: now().toISOString(),
    };
  });

  const dummyDefaultKey = btoa("default-secret-key-bytes-1234567890");
  const dummyTwKey = btoa("taiwan-secret-key-bytes-0987654321");
  const groups = new Map<string, FakeAciGroup>();
  const mockFetch = createMockAzureArmFetch(groups);

  const verifiedRegions: Array<string | undefined> = [];
  const env: DedicatedV1RuntimeEnv = {
    MOT_V1_ENABLED: "true",
    MOT_V1_COMPUTE_PROVIDER: "azure-aci",
    MOT_V1_AZURE_SUBSCRIPTION_ID: "sub-1",
    MOT_V1_AZURE_RESOURCE_GROUP: "rg-1",
    MOT_V1_AZURE_ACCESS_TOKEN: "static-arm-token",
    MOT_V1_AZURE_CONTAINER_IMAGE: "ghcr.io/voxelum/xmcl-dedicated-agent:latest",
    MOT_V1_CONTROL_PLANE_URL: "https://api-staging.xmcl.app",
    XMCL_AZURE_BLOB_ENDPOINT: "https://xmclcampstaging.blob.core.windows.net",
    XMCL_AZURE_BLOB_CONTAINER: "camp-staging",
    XMCL_AZURE_STORAGE_ACCOUNT_NAME: "xmclcampstaging",
    XMCL_AZURE_STORAGE_ACCOUNT_KEY: dummyDefaultKey,
    MOT_V1_AZURE_BLOB_REGIONS_JSON: JSON.stringify({
      "cn-taiwan-2": {
        accountName: "xmclcampstagingtw",
        endpoint: "https://xmclcampstagingtw.blob.core.windows.net",
        container: "camp-staging",
      },
    }),
    MOT_V1_AZURE_BLOB_REGION_KEYS_JSON: JSON.stringify({
      "cn-taiwan-2": dummyTwKey,
    }),
  };

  // Real SAS signing check (no injected blob mock) for legacy GET vs regional PUT
  const orchRealSas = new DedicatedV1Orchestrator(service, env, {
    fetchImpl: mockFetch,
    now,
  });

  // 1. Legacy world download uses default account (xmclcampstaging)
  const legacyDl = await orchRealSas.getWorldDownloadUrl({
    accountId: "acct_blob_region",
    serviceId: twSvc.serviceId,
  });
  assertEquals(
    new URL(legacyDl.url).hostname,
    "xmclcampstaging.blob.core.windows.net",
  );

  // 2. New lean bundle upload for cn-taiwan-2 routes to xmclcampstagingtw
  const bundlePrep = await orchRealSas.prepareLeanBundleUpload({
    accountId: "acct_blob_region",
    serviceId: twSvc.serviceId,
    sha256: "c".repeat(64),
    sizeBytes: 2048,
  });
  assertEquals(
    new URL(bundlePrep.uploadUrl).hostname,
    "xmclcampstagingtw.blob.core.windows.net",
  );

  // 3. Start + enroll reads legacy restoreUrl from default account, then prepareSnapshot writes to xmclcampstagingtw
  const alloc = await service.startService({
    accountId: "acct_blob_region",
    serviceId: twSvc.serviceId,
    idempotencyKey: "start_tw_blob_1",
  });
  const receipt = await orchRealSas.provisionAllocation(
    alloc.allocationId,
    "https://api-staging.xmcl.app",
  );
  const group = groups.get(receipt.instanceId)!;
  const injected = JSON.parse(group.secureEnv.XMCL_AGENT_CONFIG_JSON) as {
    allocationId: string;
    instanceId: string;
    enrollmentToken: string;
  };
  const enrolled = await orchRealSas.enrollAgent({
    allocationId: injected.allocationId,
    instanceId: injected.instanceId,
    enrollmentToken: injected.enrollmentToken,
  });
  assertEquals(
    new URL(enrolled.restoreUrl).hostname,
    "xmclcampstaging.blob.core.windows.net",
  );

  await service.markAgentReady(enrolled.agentToken);
  const snapPrep = await orchRealSas.prepareAgentSnapshot({
    agentToken: enrolled.agentToken,
    sha256: "d".repeat(64),
    sizeBytes: 4096,
  });
  assertEquals(
    new URL(snapPrep.uploadUrl).hostname,
    "xmclcampstagingtw.blob.core.windows.net",
  );

  // 4. Commit verifies against regional account and stamps canonical.blobRegion = "cn-taiwan-2"
  const orchVerify = new DedicatedV1Orchestrator(service, env, {
    fetchImpl: mockFetch,
    now,
    blobForRegion: (region) => ({
      presign: async (key) => ({
        url: `https://${region ?? "default"}.blob.example/${key}`,
      }),
      verifyExact: async () => {
        verifiedRegions.push(region);
        return true;
      },
    }),
  });
  await orchVerify.commitAgentSnapshot({
    agentToken: enrolled.agentToken,
    revisionId: snapPrep.revisionId,
    sha256: "d".repeat(64),
    sizeBytes: 4096,
  });
  assertEquals(verifiedRegions, ["cn-taiwan-2"]);

  const afterCommit = await service.getServiceInternal(twSvc.serviceId);
  assertEquals(afterCommit?.canonical?.blobRegion, "cn-taiwan-2");

  // 5. Subsequent world download now routes to xmclcampstagingtw!
  const regionalDl = await orchRealSas.getWorldDownloadUrl({
    accountId: "acct_blob_region",
    serviceId: twSvc.serviceId,
  });
  assertEquals(
    new URL(regionalDl.url).hostname,
    "xmclcampstagingtw.blob.core.windows.net",
  );
});
