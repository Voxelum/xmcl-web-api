import { AccountError } from "./account.ts";
import assert from "node:assert/strict";
import { MemoryBillingStore } from "./ledger.ts";
import { DedicatedRentalV1Service } from "./dedicatedRentalV1.ts";
import { DedicatedV1Orchestrator } from "./dedicatedV1Orchestrator.ts";
import {
  resolveDedicatedLoader,
  resolveRemoteModList,
  sanitizeModpackRelativePath,
} from "./dedicatedV1Modpack.ts";
import { createDedicatedRentalV1Routes } from "./routes/dedicatedRentalV1.ts";

Deno.test("dedicatedV1Modpack: resolves Fabric, Forge, NeoForge, and Modrinth/CurseForge official URLs", async () => {
  const mockFetch = ((input: string | URL) => {
    const url = String(input);
    if (url === "https://api.modrinth.com/v2/version/yrEIcolH") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: "yrEIcolH",
            project_id: "P7dR8mSH",
            files: [
              {
                filename: "fabric-api-0.92.13+1.20.1.jar",
                url: "https://cdn.modrinth.com/data/P7dR8mSH/versions/yrEIcolH/fabric-api-0.92.13%2B1.20.1.jar",
                size: 2137259,
                primary: true,
                hashes: {
                  sha1: "075a98bb7ad393f2965f10a129302074e1d61074",
                  sha512: "a".repeat(128),
                },
              },
            ],
          }),
          { status: 200 },
        ),
      );
    }
    if (url === "https://api.curseforge.com/v1/mods/238222/files/5846810") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              id: 5846810,
              modId: 238222,
              fileName: "jei-1.20.1-forge-15.20.0.105.jar",
              downloadUrl: "https://edge.forgecdn.net/files/5846/810/jei-1.20.1-forge-15.20.0.105.jar",
              fileLength: 1400123,
              hashes: [{ algo: 1, value: "b".repeat(40) }],
            },
          }),
          { status: 200 },
        ),
      );
    }
    if (url === "https://api.curseforge.com/v1/mods/999/files/111") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              id: 111,
              modId: 999,
              fileName: "blocked.jar",
              downloadUrl: null,
              fileLength: 100,
              hashes: [],
            },
          }),
          { status: 200 },
        ),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  }) as typeof fetch;

  const fabric = await resolveDedicatedLoader({
    minecraftVersion: "1.20.1",
    loaderKind: "fabric",
    loaderVersion: "0.16.10",
  });
  assert.equal(
    fabric.jarUrl,
    "https://meta.fabricmc.net/v2/versions/loader/1.20.1/0.16.10/1.0.3/server/jar",
  );

  const neoforge = await resolveDedicatedLoader({
    minecraftVersion: "1.21.1",
    loaderKind: "neoforge",
    loaderVersion: "21.1.115",
  });
  assert.equal(
    neoforge.jarUrl,
    "https://maven.neoforged.net/releases/net/neoforged/neoforge/21.1.115/neoforge-21.1.115-installer.jar",
  );

  const forge = await resolveDedicatedLoader({
    minecraftVersion: "1.20.1",
    loaderKind: "forge",
    loaderVersion: "47.3.0",
  });
  assert.equal(
    forge.jarUrl,
    "https://maven.minecraftforge.net/net/minecraftforge/forge/1.20.1-47.3.0/forge-1.20.1-47.3.0-installer.jar",
  );

  const mods = await resolveRemoteModList(
    [
      {
        provider: "modrinth",
        projectId: "P7dR8mSH",
        fileId: "yrEIcolH",
        path: "mods/fabric-api-0.92.13+1.20.1.jar",
      },
      {
        provider: "curseforge",
        projectId: "238222",
        fileId: "5846810",
        path: "mods/jei.jar",
      },
    ],
    { fetchImpl: mockFetch, curseforgeApiKey: "test-key" },
  );
  assert.equal(mods.length, 2);
  assert.equal(mods[0].sha512, "a".repeat(128));
  assert.equal(mods[1].url, "https://edge.forgecdn.net/files/5846/810/jei-1.20.1-forge-15.20.0.105.jar");

  await assert.rejects(
    () =>
      resolveRemoteModList(
        [
          {
            provider: "curseforge",
            projectId: "999",
            fileId: "111",
            path: "mods/blocked.jar",
          },
        ],
        { fetchImpl: mockFetch, curseforgeApiKey: "test-key" },
      ),
    /curseforge_distribution_disabled/,
  );

  assert.throws(() => sanitizeModpackRelativePath("../evil.jar"), /invalid_mod_path/);
});

Deno.test("DedicatedV1Orchestrator: lean bundle upload + modpack config -> delivered on Agent enroll", async () => {
  const store = new MemoryBillingStore();
  await store.transaction((state) => {
    state.balances.set("acct_1", { availableMinor: 2000, reservedMinor: 0 });
  });
  const service = new DedicatedRentalV1Service(store);
  const created = await service.createService({
    accountId: "acct_1",
    offerId: "dedicated-tpe-4g",
    offerVersion: 1,
    name: "Fabric SMP",
    idempotencyKey: "sub-1",
  });

  const uploadedBlobs = new Map<string, { sha256: string; sizeBytes: number }>();
  const mockBlob = {
    presign: async (key: string, method: "GET" | "PUT"): Promise<{ url: string; headers?: Record<string, string> }> => ({
      url: `https://blob.example/${method}/${key}`,
      headers: method === "PUT" ? { "x-ms-blob-type": "BlockBlob" } : undefined,
    }),
    verifyExact: async (target: { key: string; sha256: string; sizeBytes: number }) => {
      const stored = uploadedBlobs.get(target.key);
      return !!stored && stored.sha256 === target.sha256 && stored.sizeBytes === target.sizeBytes;
    },
  };
  const mockFetch = ((input: string | URL) => {
    if (String(input).includes("/version/yrEIcolH")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: "yrEIcolH",
            project_id: "P7dR8mSH",
            files: [{
              filename: "fabric-api.jar",
              url: "https://cdn.modrinth.com/data/P7dR8mSH/versions/yrEIcolH/fabric-api.jar",
              size: 12345,
              primary: true,
              hashes: { sha512: "f".repeat(128) },
            }],
          }),
          { status: 200 },
        ),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  }) as typeof fetch;

  const orch = new DedicatedV1Orchestrator(
    service,
    { MOT_V1_ENABLED: "true", MOT_V1_BLOB_PREFIX: "mot-test" },
    { blob: mockBlob, fetchImpl: mockFetch },
  );

  const bundleSha = "c".repeat(64);
  const logs: string[] = [];
  const original = console.info;
  const warnings: string[] = [];
  const warn = console.warn;
  const missing = new AccountError(503, "azure_blob_region_key_not_configured:private-region");
  const failing = new DedicatedV1Orchestrator(
    service,
    { MOT_V1_ENABLED: "true", MOT_V1_BLOB_PREFIX: "mot-test" },
    { blob: { ...mockBlob, presign: () => Promise.reject(missing) } },
  );
  console.info = (line) => logs.push(line);
  console.warn = (line) => warnings.push(line);
  try {
    await assert.rejects(failing.prepareLeanBundleUpload({
      accountId: "acct_1", serviceId: created.serviceId, sha256: bundleSha, sizeBytes: 4096,
    }), (error) => error === missing);
    const grant = await orch.prepareLeanBundleUpload({
      accountId: "acct_1",
      serviceId: created.serviceId,
      sha256: bundleSha,
      sizeBytes: 4096,
    });
    const pending = await service.getPendingBundleUpload("acct_1", created.serviceId);
    uploadedBlobs.set(pending!.blobKey, { sha256: bundleSha, sizeBytes: 4096 });

    const updated = await orch.configureServiceModpack({
      accountId: "acct_1",
      serviceId: created.serviceId,
      minecraftVersion: "1.20.1",
      loaderKind: "fabric",
      loaderVersion: "0.16.10",
      bundleId: grant.bundleId,
      remoteMods: [{
        provider: "modrinth",
        projectId: "P7dR8mSH",
        fileId: "yrEIcolH",
        path: "mods/fabric-api.jar",
      }],
      motd: "Fabric 1.20.1 SMP",
      onlineMode: false,
    });
    assert.equal(updated.modpack?.loader.kind, "fabric");
    assert.equal(updated.modpack?.remoteMods.length, 1);
    assert.equal(updated.modpack?.bundleSha256, bundleSha);

    const alloc = await service.startService({
      accountId: "acct_1",
      serviceId: created.serviceId,
      idempotencyKey: "start-1",
    });
    await service.recordCreateReceipt({
      allocationId: alloc.allocationId,
      instanceId: "ecs-fabric-1",
    });
    const internal = await service.getAllocationInternal(alloc.allocationId);

    const enrollPayload = await orch.enrollAgent({
      allocationId: alloc.allocationId,
      instanceId: "ecs-fabric-1",
      enrollmentToken: internal!.enrollmentToken!,
    });
    assert.equal(enrollPayload.modpack?.loader.kind, "fabric");
    assert.equal(enrollPayload.modpack?.bundleUrl, `https://blob.example/GET/${pending!.blobKey}`);
    assert.equal(enrollPayload.modpack?.remoteMods[0].url, "https://cdn.modrinth.com/data/P7dR8mSH/versions/yrEIcolH/fabric-api.jar");
    assert.equal(enrollPayload.modpack?.motd, "Fabric 1.20.1 SMP");

  } finally {
    console.info = original;
    console.warn = warn;
  }
  assert.deepEqual(warnings.map((line) => JSON.parse(line)), [{
    event: "blob_prepare_failure_stage", operation: "bundle", stage: "presign", status: 503,
  }]);
  assert.equal(logs.length, 2);
  const [failure, commit] = logs.map((line) => JSON.parse(line));
  assert.equal(failure.event, "bundle_prepare_failed");
  assert.equal(failure.reason, "azure_blob_region_key_not_configured");
  assert.match(failure.service, /^[0-9a-f]{32}$/);
  assert.equal(commit.event, "bundle_committed");
  assert.equal(commit.service, failure.service);
  for (const raw of [created.serviceId, "private-region", "acct_1", "blob.example", bundleSha]) {
    assert(!logs.join("").includes(raw));
  }

  const app = createDedicatedRentalV1Routes(
    service,
    () =>
      Promise.resolve({
        sessions: {
          verify: () =>
            Promise.resolve({
              accountId: "acct_1",
              sessionId: "sess_1",
              scopes: ["account:read", "account:write"],
            }),
        },
      } as never),
    { blob: mockBlob, fetchImpl: mockFetch },
  );
  const res = await app.request(
    `/v1/dedicated-rental/services/${created.serviceId}/bundle/prepare`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer test",
        "content-type": "application/json",
      },
      body: JSON.stringify({ sha256: "d".repeat(64), sizeBytes: 1024 }),
    },
    { MOT_V1_ENABLED: "true", MOT_V1_BLOB_PREFIX: "mot-test" } as never,
  );
  assert.equal(res.status, 200);
});
