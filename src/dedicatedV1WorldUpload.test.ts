import assert from "node:assert/strict";
import { AccountError } from "./account.ts";
import { BillingService } from "./billing.ts";
import {
  DedicatedRentalV1Service,
  MAX_WORLD_UPLOADS_PER_WINDOW,
  WORLD_UPLOAD_WINDOW_MS,
} from "./dedicatedRentalV1.ts";
import {
  DedicatedV1Orchestrator,
  type DedicatedV1RuntimeDeps,
  type DedicatedV1RuntimeEnv,
} from "./dedicatedV1Orchestrator.ts";
import { MemoryBillingStore } from "./ledger.ts";
import { createDedicatedRentalV1Routes } from "./routes/dedicatedRentalV1.ts";

function createWorldUploadFixture(opts?: {
  blobRegionsJson?: string;
}) {
  let clock = Date.parse("2026-12-20T12:00:00.000Z");
  let seq = 0;
  const store = new MemoryBillingStore();
  const billing = new BillingService(store, {
    currency: "USD",
    rates: [],
    now: () => new Date(clock),
    createId: (p) => `${p}_${++seq}`,
  });
  const service = new DedicatedRentalV1Service(store, {
    currency: "USD",
    now: () => new Date(clock),
    createId: (p) => `${p}_${++seq}`,
  });

  const blobs = new Map<string, { sizeBytes: number; region?: string; sha256?: string }>();
  const presignedCalls: Array<{
    region?: string;
    key: string;
    method: string;
  }> = [];

  const makeSigner = (region?: string) => ({
    presign: (key: string, method: "GET" | "PUT" | "HEAD") => {
      presignedCalls.push({ region, key, method });
      const host = region ? `${region}.blob.invalid` : "default.blob.invalid";
      return Promise.resolve({
        url: `https://${host}/${key}?sig=test`,
        ...(method === "PUT"
          ? {
            headers: {
              "if-none-match": "*",
              "x-ms-blob-type": "BlockBlob",
            },
          }
          : {}),
      });
    },
    verifyExact: (input: { key: string; sha256: string; sizeBytes: number }) => {
      const found = blobs.get(input.key);
      return Promise.resolve(
        Boolean(found && found.sizeBytes === input.sizeBytes &&
          (!found.sha256 || found.sha256 === input.sha256)),
      );
    },
    headObject: (key: string) => {
      const found = blobs.get(key);
      if (!found) return Promise.resolve({ exists: false });
      return Promise.resolve({ exists: true, contentLength: found.sizeBytes });
    },
  });

  const deps: DedicatedV1RuntimeDeps = {
    now: () => new Date(clock),
    blobForRegion: (region) => makeSigner(region),
  };

  const env: DedicatedV1RuntimeEnv = {
    MOT_V1_ENABLED: "true",
    MOT_V1_BLOB_PREFIX: "dedicated-v1-test",
    ...(opts?.blobRegionsJson
      ? { MOT_V1_AZURE_BLOB_REGIONS_JSON: opts.blobRegionsJson }
      : {}),
  };

  const orchestrator = new DedicatedV1Orchestrator(service, env, deps);

  async function createFundedService(accountId = "acct_upload") {
    await billing.applyAdminOperation({
      operationId: `fund_${accountId}_${++seq}`,
      action: "balance_adjust",
      accountId,
      amountMinor: 50_000,
      reason: "test",
    });
    const offer = service.listOffers().offers[0];
    return await service.createService({
      accountId,
      offerId: offer.offerId,
      offerVersion: offer.version,
      name: "World Upload Test",
      idempotencyKey: `svc_${accountId}_${++seq}`,
    });
  }

  return {
    billing,
    service,
    orchestrator,
    deps,
    env,
    blobs,
    presignedCalls,
    createFundedService,
    advanceMs: (ms: number) => {
      clock += ms;
    },
  };
}

const VALID_SHA256 =
  "a".repeat(32) + "0123456789abcdef0123456789abcdef";

Deno.test("dedicated v1 world upload: prepare + commit updates canonical, clears pending, and enroll honors blobRegion", async () => {
  const fx = createWorldUploadFixture({
    blobRegionsJson: JSON.stringify({
      "cn-taiwan-2": {
        accountName: "xmcltw2",
        container: "dedicated-v1",
      },
    }),
  });
  const created = await fx.createFundedService("acct_happy");

  // Prepare upload with uppercase sha256 to verify lowercase normalization
  const prepared = await fx.orchestrator.prepareWorldUpload({
    accountId: "acct_happy",
    serviceId: created.serviceId,
    sha256: VALID_SHA256.toUpperCase(),
    sizeBytes: 4096,
  });
  assert.ok(prepared.uploadId.startsWith("dwup_"));
  assert.ok(prepared.uploadUrl.includes(`/services/${created.serviceId}/world-uploads/${prepared.uploadId}.tar.gz`));
  assert.equal(prepared.headers["x-ms-blob-type"], "BlockBlob");
  assert.ok(Date.parse(prepared.expiresAt) > Date.parse("2026-12-20T12:00:00.000Z"));

  // Pending upload is persisted on the service record
  const beforeCommit = await fx.service.getService("acct_happy", created.serviceId);
  assert.equal(beforeCommit.service.pendingWorldUpload?.uploadId, prepared.uploadId);
  assert.equal(beforeCommit.service.pendingWorldUpload?.sha256, VALID_SHA256);
  assert.equal(beforeCommit.service.pendingWorldUpload?.sizeBytes, 4096);
  const expectedBlobKey = beforeCommit.service.pendingWorldUpload!.blobKey;
  const expectedBlobRegion = beforeCommit.service.pendingWorldUpload!.blobRegion;

  // Simulate client PUT to Azure Blob Storage
  fx.blobs.set(expectedBlobKey, { sizeBytes: 4096, region: expectedBlobRegion });

  // Commit upload
  const updated = await fx.orchestrator.commitWorldUpload({
    accountId: "acct_happy",
    serviceId: created.serviceId,
    uploadId: prepared.uploadId,
  });
  assert.equal(updated.pendingWorldUpload, undefined);
  assert.ok(updated.canonical);
  assert.equal(updated.canonical.allocationId, "manual_upload");
  assert.equal(updated.canonical.blobKey, expectedBlobKey);
  assert.equal(updated.canonical.blobRegion, expectedBlobRegion);
  assert.equal(updated.canonical.sha256, VALID_SHA256);
  assert.equal(updated.canonical.sizeBytes, 4096);
  assert.equal(updated.canonical.generation, updated.generation);

  // Start service, bind instanceId, and enroll agent -> restoreUrl & restoreSha256 point to committed upload
  const alloc = await fx.service.startService({
    accountId: "acct_happy",
    serviceId: created.serviceId,
    idempotencyKey: "start-after-upload",
  });
  await fx.service.recordCreateReceipt({
    allocationId: alloc.allocationId,
    instanceId: "inst-world-upload",
  });
  const internalAlloc = await fx.service.getAllocationInternal(
    alloc.allocationId,
  );
  const enrolled = await fx.orchestrator.enrollAgent({
    allocationId: alloc.allocationId,
    instanceId: "inst-world-upload",
    enrollmentToken: internalAlloc!.enrollmentToken!,
  });
  assert.ok(enrolled.restoreUrl.includes(expectedBlobKey));
  assert.equal(enrolled.restoreSha256, VALID_SHA256);
});

Deno.test("dedicated v1 world upload: rejects running server on prepare and commit", async () => {
  const fx = createWorldUploadFixture();
  const created = await fx.createFundedService("acct_running");

  // Prepare while stopped first
  const prepared = await fx.orchestrator.prepareWorldUpload({
    accountId: "acct_running",
    serviceId: created.serviceId,
    sha256: VALID_SHA256,
    sizeBytes: 1024,
  });
  const { service: svcBeforeStart } = await fx.service.getService(
    "acct_running",
    created.serviceId,
  );
  fx.blobs.set(svcBeforeStart.pendingWorldUpload!.blobKey, { sizeBytes: 1024 });

  // Start service -> now has active non-terminal allocation
  await fx.service.startService({
    accountId: "acct_running",
    serviceId: created.serviceId,
    idempotencyKey: "start-running",
  });

  await assert.rejects(
    () =>
      fx.orchestrator.prepareWorldUpload({
        accountId: "acct_running",
        serviceId: created.serviceId,
        sha256: VALID_SHA256,
        sizeBytes: 1024,
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 409 &&
      err.code === "dedicated_world_upload_requires_stopped",
  );

  await assert.rejects(
    () =>
      fx.orchestrator.commitWorldUpload({
        accountId: "acct_running",
        serviceId: created.serviceId,
        uploadId: prepared.uploadId,
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 409 &&
      err.code === "dedicated_world_upload_requires_stopped",
  );
});

Deno.test("dedicated v1 world upload: rejects quota overflow and invalid metadata", async () => {
  const fx = createWorldUploadFixture();
  const created = await fx.createFundedService("acct_validation");
  const maxBytes = created.offer.maxStorageGiB * 1024 * 1024 * 1024;

  // Quota overflow
  await assert.rejects(
    () =>
      fx.orchestrator.prepareWorldUpload({
        accountId: "acct_validation",
        serviceId: created.serviceId,
        sha256: VALID_SHA256,
        sizeBytes: maxBytes + 1,
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 422 &&
      err.code === "world_upload_exceeds_quota",
  );

  // Invalid sha256
  await assert.rejects(
    () =>
      fx.orchestrator.prepareWorldUpload({
        accountId: "acct_validation",
        serviceId: created.serviceId,
        sha256: "not-a-sha256",
        sizeBytes: 512,
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 422 &&
      err.code === "invalid_world_upload_metadata",
  );

  // Invalid sizeBytes (0 / negative / float)
  for (const badSize of [0, -10, 12.5]) {
    await assert.rejects(
      () =>
        fx.orchestrator.prepareWorldUpload({
          accountId: "acct_validation",
          serviceId: created.serviceId,
          sha256: VALID_SHA256,
          sizeBytes: badSize,
        }),
      (err: unknown) =>
        err instanceof AccountError &&
        err.status === 422 &&
        err.code === "invalid_world_upload_metadata",
    );
  }
});

Deno.test("dedicated v1 world upload: rejects commit when blob is missing, size mismatches, or uploadId unknown", async () => {
  const fx = createWorldUploadFixture();
  const created = await fx.createFundedService("acct_blob_check");

  const prepared = await fx.orchestrator.prepareWorldUpload({
    accountId: "acct_blob_check",
    serviceId: created.serviceId,
    sha256: VALID_SHA256,
    sizeBytes: 2048,
  });
  const { service: svc } = await fx.service.getService(
    "acct_blob_check",
    created.serviceId,
  );
  const blobKey = svc.pendingWorldUpload!.blobKey;

  // Unknown uploadId -> 404
  await assert.rejects(
    () =>
      fx.orchestrator.commitWorldUpload({
        accountId: "acct_blob_check",
        serviceId: created.serviceId,
        uploadId: "dwup_nonexistent",
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 404 &&
      err.code === "world_upload_not_found",
  );

  // Missing blob -> 422
  await assert.rejects(
    () =>
      fx.orchestrator.commitWorldUpload({
        accountId: "acct_blob_check",
        serviceId: created.serviceId,
        uploadId: prepared.uploadId,
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 422 &&
      err.code === "world_upload_missing_or_size_mismatch",
  );

  // Size mismatch -> 422
  fx.blobs.set(blobKey, { sizeBytes: 1024 });
  await assert.rejects(
    () =>
      fx.orchestrator.commitWorldUpload({
        accountId: "acct_blob_check",
        serviceId: created.serviceId,
        uploadId: prepared.uploadId,
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 422 &&
      err.code === "world_upload_missing_or_size_mismatch",
  );
});

Deno.test("dedicated v1 world upload: enforces 10 prepares per 60 minutes rate limit", async () => {
  const fx = createWorldUploadFixture();
  const created = await fx.createFundedService("acct_ratelimit");

  for (let i = 0; i < MAX_WORLD_UPLOADS_PER_WINDOW; i++) {
    await fx.orchestrator.prepareWorldUpload({
      accountId: "acct_ratelimit",
      serviceId: created.serviceId,
      sha256: VALID_SHA256,
      sizeBytes: 1024,
    });
  }

  // 11th prepare within 60 min -> 429
  await assert.rejects(
    () =>
      fx.orchestrator.prepareWorldUpload({
        accountId: "acct_ratelimit",
        serviceId: created.serviceId,
        sha256: VALID_SHA256,
        sizeBytes: 1024,
      }),
    (err: unknown) =>
      err instanceof AccountError &&
      err.status === 429 &&
      err.code === "world_upload_rate_limited",
  );

  // Advancing past 60 min window allows preparing again
  fx.advanceMs(WORLD_UPLOAD_WINDOW_MS + 1000);
  const afterWindow = await fx.orchestrator.prepareWorldUpload({
    accountId: "acct_ratelimit",
    serviceId: created.serviceId,
    sha256: VALID_SHA256,
    sizeBytes: 1024,
  });
  assert.ok(afterWindow.uploadId.startsWith("dwup_"));
});

Deno.test("dedicated v1 world upload HTTP routes: prepare + commit end-to-end", async () => {
  const fx = createWorldUploadFixture();
  const created = await fx.createFundedService("acct_http");
  const authResolver = () =>
    Promise.resolve({
      sessions: {
        verify: () =>
          Promise.resolve({
            accountId: "acct_http",
            sessionId: "sess-world-upload",
            scopes: ["account:read", "account:write"],
          }),
      },
    }) as never;

  const app = createDedicatedRentalV1Routes(
    fx.service,
    authResolver,
    fx.deps,
  );

  const prepRes = await app.request(
    `/v1/dedicated-rental/services/${created.serviceId}/world/upload/prepare`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ sha256: VALID_SHA256, sizeBytes: 8192 }),
    },
  );
  assert.equal(prepRes.status, 200);
  const prepJson = await prepRes.json() as {
    uploadId: string;
    uploadUrl: string;
    headers: Record<string, string>;
    expiresAt: string;
  };
  assert.ok(prepJson.uploadId.startsWith("dwup_"));
  assert.equal(prepJson.headers["x-ms-blob-type"], "BlockBlob");

  const { service: svc } = await fx.service.getService(
    "acct_http",
    created.serviceId,
  );
  fx.blobs.set(svc.pendingWorldUpload!.blobKey, { sizeBytes: 8192 });

  const commitRes = await app.request(
    `/v1/dedicated-rental/services/${created.serviceId}/world/upload/commit`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ uploadId: prepJson.uploadId }),
    },
  );
  assert.equal(commitRes.status, 200);
  const commitJson = await commitRes.json() as {
    canonical?: { allocationId: string; sha256: string; sizeBytes: number };
    pendingWorldUpload?: unknown;
  };
  assert.equal(commitJson.canonical?.allocationId, "manual_upload");
  assert.equal(commitJson.canonical?.sha256, VALID_SHA256);
  assert.equal(commitJson.canonical?.sizeBytes, 8192);
  assert.equal(commitJson.pendingWorldUpload, undefined);
});

Deno.test("manual upload: equal length cannot substitute for a digest match; reject unrepresentable PUTs", async () => {
  const f = createWorldUploadFixture();
  const { serviceId } = await f.createFundedService();
  const owner = { serviceId, accountId: "acct_upload" };
  await assert.rejects(f.orchestrator.prepareWorldUpload({
    ...owner, sha256: VALID_SHA256, sizeBytes: 5000 * 1024 ** 2 + 1,
  }), /world_upload_exceeds_quota/);
  const { uploadId } = await f.orchestrator.prepareWorldUpload({ ...owner, sha256: VALID_SHA256, sizeBytes: 100 });
  const s = (await f.service.getServiceInternal(serviceId))!;
  f.blobs.set(s.pendingWorldUpload!.blobKey, { sizeBytes: 100, sha256: "f".repeat(64) });
  await assert.rejects(f.orchestrator.commitWorldUpload({ ...owner, uploadId }), /world_upload_missing_or_size_mismatch/);
  assert.equal((await f.service.getServiceInternal(serviceId))?.canonical, undefined);
});
