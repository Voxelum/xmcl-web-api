import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { Hono } from "hono";
import { BillingService } from "./billing.ts";
import { MemoryBillingStore } from "./ledger.ts";
import { DedicatedRentalV1Service } from "./dedicatedRentalV1.ts";
import { createDedicatedRentalV1Routes } from "./routes/dedicatedRentalV1.ts";
import { buildDedicatedV1BootstrapScript } from "./dedicatedV1Bootstrap.ts";
import type { DedicatedV1RuntimeDeps } from "./dedicatedV1Orchestrator.ts";
import type { AppEnv } from "./types.ts";

Deno.test("buildDedicatedV1BootstrapScript hardens systemd with unprivileged xmcl-mc user and fallback", () => {
  const script = buildDedicatedV1BootstrapScript({
    agentDownloadUrl: "https://blob.invalid/agent?sig=1",
    agentSha256: "a".repeat(64),
    agentConfigJson: JSON.stringify({ allocationId: "dalloc_1" }),
  });
  assert.match(script, /useradd --system --no-create-home --shell \/usr\/sbin\/nologin xmcl-mc/);
  assert.match(script, /has_java21\(\)/);
  assert.match(script, /install_jre21 &/);
  assert.match(script, /install_agent &/);
  assert.match(script, /wait \$PID_JRE/);
  assert.match(script, /wait \$PID_AGENT/);
  assert.match(script, /chown xmcl-mc:xmcl-mc \/etc\/xmcl-dedicated\/agent\.json/);
  assert.match(script, /chmod 600 \/etc\/xmcl-dedicated\/agent\.json/);
  assert.match(script, /xmcl-dedicated-agent\.service/);
  assert.match(script, /nohup su -s \/bin\/sh xmcl-mc/);
  assert.match(script, /echo BOOTSTRAP_OK/);

  const unitMatch = script.match(/echo '([^']+)' \| base64 -d > \/etc\/systemd\/system\/xmcl-dedicated-agent\.service/);
  assert.ok(unitMatch);
  const unit = Buffer.from(unitMatch[1], "base64").toString("utf8");
  assert.match(unit, /User=xmcl-mc/);
  assert.match(unit, /NoNewPrivileges=true/);
  assert.match(unit, /ProtectSystem=strict/);
  assert.match(unit, /Restart=on-failure/);
});

Deno.test("Slice 2 full orchestrated lifecycle (subscribe -> start/create -> reconcile -> TOFU bootstrap -> enroll -> ready -> stop -> manifest-last save -> release & billing -> Gen2 restore)", async () => {
  let clock = Date.parse("2026-12-10T10:00:00.000Z");
  let seq = 0;
  const store = new MemoryBillingStore();
  const billing = new BillingService(store, {
    currency: "USD",
    rates: [],
    now: () => new Date(clock),
    createId: (p) => `${p}_${++seq}`,
  });
  const dedicated = new DedicatedRentalV1Service(store, {
    dnsBaseDomain: "play.test",
    currency: "USD",
    now: () => new Date(clock),
    createId: (p) => `${p}_${++seq}`,
  });

  await billing.applyAdminOperation({
    operationId: "fund-slice2",
    action: "balance_adjust",
    accountId: "acc-s2",
    amountMinor: 1000,
    reason: "test",
  });

  // In-memory provider + blob doubles
  let instances: Array<{
    id: string;
    name: string;
    status: string;
    pendingStatus: string;
    address: string;
  }> = [];
  const blobs = new Map<string, Uint8Array>();
  let lastBootstrapConfig: Record<string, unknown> | undefined;

  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const deleted: string[] = [];
  const deps: DedicatedV1RuntimeDeps = {
    dns: {
      async upsertARecord() {},
      async deleteARecord(name) {
        entered.resolve();
        await resume.promise;
        deleted.push(name);
      },
    },
    now: () => new Date(clock),
    lightnode: {
      submitCreateInstance(input) {
        const idx = instances.length + 1;
        const id = `ecs-test-${idx}`;
        instances.push({
          id,
          name: input.instanceName,
          status: "STARTED",
          pendingStatus: "NONE",
          address: `203.0.113.${10 + idx}`,
        });
        return Promise.resolve({ asyncTaskUUID: `task-c-${id}`, instanceId: id });
      },
      getInstance(instanceId) {
        const found = instances.find((i) => i.id === instanceId);
        if (!found) return Promise.resolve(undefined);
        return Promise.resolve({
          id: found.id,
          name: found.name,
          regionCode: "cn-taiwan-2",
          zoneCode: "cn-taiwan-2-a",
          cpu: 2,
          memoryGiB: 4,
          systemDiskGiB: 50,
          dataDiskGiB: 100,
          status: found.status,
          pendingStatus: found.pendingStatus,
          address: found.address,
        });
      },
      listInstances() {
        return Promise.resolve(
          instances.map((found) => ({
            id: found.id,
            name: found.name,
            regionCode: "cn-taiwan-2",
            zoneCode: "cn-taiwan-2-a",
            cpu: 2,
            memoryGiB: 4,
            systemDiskGiB: 50,
            dataDiskGiB: 100,
            status: found.status,
            pendingStatus: found.pendingStatus,
            address: found.address,
          })),
        );
      },
      submitReleaseInstance(instanceId) {
        instances = instances.filter((i) => i.id !== instanceId);
        return Promise.resolve({ asyncTaskUUID: `task-d-${instanceId}` });
      },
    },
    blob: {
      presign(key, method) {
        return Promise.resolve({
          url: `https://blob.invalid/${encodeURIComponent(key)}?method=${method}`,
        });
      },
      verifyExact({ key, sha256, sizeBytes }) {
        const bytes = blobs.get(key);
        if (!bytes || bytes.byteLength !== sizeBytes) return Promise.resolve(false);
        const actual = createHash("sha256").update(bytes).digest("hex");
        return Promise.resolve(actual === sha256);
      },
    },
    sshBootstrap: async (opts) => {
      const fp = `SHA256:host-${opts.host}`;
      await opts.onObservedFingerprint(fp);
      lastBootstrapConfig = JSON.parse(opts.agentConfigJson);
      return { fingerprint: fp, stdout: "BOOTSTRAP_OK" };
    },
  };

  const fakeResolve = () =>
    Promise.resolve({
      sessions: {
        verify: () =>
          Promise.resolve({
            accountId: "acc-s2",
            sessionId: "sess-s2",
            scopes: ["account:read", "account:write"],
          }),
      },
    }) as any;

  const app = new Hono<AppEnv>();
  app.route("/", createDedicatedRentalV1Routes(dedicated, fakeResolve, deps));

  const runtimeEnv = {
    MOT_V1_ENABLED: "true",
    MOT_V1_LIGHTNODE_IMAGE_UUID: "img-test",
    MOT_V1_LIGHTNODE_FIREWALL_UUID: "fw-test",
    MOT_V1_LIGHTNODE_SSH_KEY_UUID: "key-test",
    MOT_V1_AGENT_BLOB_KEY: "mot-poc/artifacts/agent",
    MOT_V1_AGENT_SHA256: "b".repeat(64),
    MOT_V1_SSH_PRIVATE_KEY: "fake-rsa-key",
    MOT_V1_BLOB_PREFIX: "mot-v1-test",
  } as any;

  const authHeaders = (key?: string) => ({
    authorization: "Bearer test-token",
    ...(key ? { "idempotency-key": key } : {}),
    "content-type": "application/json",
  });

  // 1. Subscribe
  const subRes = await app.request(
    "/v1/dedicated-rental/services",
    {
      method: "POST",
      headers: authHeaders("sub-1"),
      body: JSON.stringify({ offerId: "dedicated-tpe-4g", offerVersion: 1, subdomain: "save-race" }),
    },
    runtimeEnv,
  );
  assert.equal(subRes.status, 201);
  const svc = await subRes.json();

  // 2. Start Gen1 (creates LightNode VM)
  const startRes = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/start`,
    { method: "POST", headers: authHeaders("start-g1") },
    runtimeEnv,
  );
  assert.equal(startRes.status, 202);
  const g1 = await startRes.json();
  assert.equal(g1.instanceId, "ecs-test-1");
  assert.equal(g1.enrollmentToken, undefined); // redacted from public API

  // 3. Reconcile -> transitions to bootstrapping with public IP
  const recRes = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/reconcile`,
    { method: "POST", headers: authHeaders() },
    runtimeEnv,
  );
  assert.equal(recRes.status, 200);
  const rec = await recRes.json();
  assert.equal(rec.stage, "bootstrapping");
  assert.equal(rec.ip, "203.0.113.11");

  // 4. Bootstrap -> pins TOFU host key & passes one-time enrollment token
  const bootRes = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/bootstrap`,
    { method: "POST", headers: authHeaders() },
    runtimeEnv,
  );
  assert.equal(bootRes.status, 200);
  const boot = await bootRes.json();
  assert.equal(boot.pinnedHostFingerprint, "SHA256:host-203.0.113.11");
  assert.ok(lastBootstrapConfig?.enrollmentToken);

  // 5. Outbound Agent enroll
  const enrollRes = await app.request(
    "/internal/dedicated-v1/enroll",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        allocationId: g1.allocationId,
        instanceId: g1.instanceId,
        enrollmentToken: lastBootstrapConfig!.enrollmentToken,
      }),
    },
    runtimeEnv,
  );
  assert.equal(enrollRes.status, 200);
  const enrolled = await enrollRes.json();
  assert.ok(enrolled.agentToken);
  assert.equal(enrolled.restoreUrl, "");

  // Replay rejected
  const replayRes = await app.request(
    "/internal/dedicated-v1/enroll",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        allocationId: g1.allocationId,
        instanceId: g1.instanceId,
        enrollmentToken: lastBootstrapConfig!.enrollmentToken,
      }),
    },
    runtimeEnv,
  );
  assert.equal(replayRes.status, 409);

  // 6. Agent ready + 10 min gameplay + heartbeat
  const readyRes = await app.request(
    "/internal/dedicated-v1/ready",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrolled.agentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ allocationId: g1.allocationId }),
    },
    runtimeEnv,
  );
  assert.equal(readyRes.status, 200);

  // Release before save must be refused (409)
  const earlyRelease = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/release`,
    { method: "POST", headers: authHeaders(), body: "{}" },
    runtimeEnv,
  );
  assert.equal(earlyRelease.status, 409);

  clock += 600_000; // 10 minutes

  // 7. User Stop -> heartbeat sees desiredState=stop
  const stopRes = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/stop`,
    { method: "POST", headers: authHeaders("stop-g1") },
    runtimeEnv,
  );
  assert.equal(stopRes.status, 202);

  const hbRes = await app.request(
    "/internal/dedicated-v1/heartbeat",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrolled.agentToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    },
    runtimeEnv,
  );
  assert.equal(hbRes.status, 200);
  assert.equal((await hbRes.json()).desiredState, "stop");

  // 8. Snapshot prepare -> upload -> commit (manifest-last verification)
  const worldBytes = new TextEncoder().encode("gen1-world-tar-gz");
  const worldSha = createHash("sha256").update(worldBytes).digest("hex");

  const prepRes = await app.request(
    "/internal/dedicated-v1/snapshot/prepare",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrolled.agentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sha256: worldSha, sizeBytes: worldBytes.byteLength }),
    },
    runtimeEnv,
  );
  assert.equal(prepRes.status, 200);
  const prep = await prepRes.json();

  // Commit before blob upload fails closed (409)
  const badCommit = await app.request(
    "/internal/dedicated-v1/snapshot/commit",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrolled.agentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        revisionId: prep.revisionId,
        sha256: worldSha,
        sizeBytes: worldBytes.byteLength,
      }),
    },
    runtimeEnv,
  );
  assert.equal(badCommit.status, 409);

  // Store exact bytes -> commit succeeds
  const blobKey = decodeURIComponent(new URL(prep.uploadUrl).pathname.slice(1));
  blobs.set(blobKey, worldBytes);

  const okCommit = await app.request(
    "/internal/dedicated-v1/snapshot/commit",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrolled.agentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        revisionId: prep.revisionId,
        sha256: worldSha,
        sizeBytes: worldBytes.byteLength,
      }),
    },
    runtimeEnv,
  );
  assert.equal(okCommit.status, 200);

  // 9. Release Gen1 -> deletes VM & settles billing (1h minimum = 26 minor, refund 26 minor)
  const release = app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/release`,
    { method: "POST", headers: authHeaders(), body: "{}" },
    runtimeEnv,
  );
  await Promise.race([entered.promise, Promise.resolve(release).then(() => { throw Error("release skipped DNS"); })]);
  const concurrent = (action: string) => app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/${action}`,
    { method: "POST", headers: authHeaders("stop-g1"), body: "{}" }, runtimeEnv,
  );
  assert.equal((await concurrent("stop")).status, 202);
  const retry = await concurrent("release");
  assert.equal(retry.status, 200);
  const settled = await retry.json();
  assert.equal(settled.stage, "released");
  assert.equal(settled.releasedReservation.amountMinor, 26);
  // Starting the next generation is fenced even after compute has settled.
  assert.equal((await concurrent("start")).status, 409);
  const reuse = await app.request("/v1/dedicated-rental/services", {
    method: "POST", headers: authHeaders("race-reuse"),
    body: JSON.stringify({ offerId: "dedicated-tpe-4g", offerVersion: 1, subdomain: "save-race" }),
  }, runtimeEnv);
  assert.equal(reuse.status, 409);
  assert.equal(instances.length, 0);
  assert.deepEqual(deleted, []);
  resume.resolve();
  const relRes = await release;
  assert.deepEqual(deleted, ["save-race.play.test"]);
  assert.equal(relRes.status, 200);
  const rel = await relRes.json();
  assert.equal(rel.stage, "released");
  assert.equal(rel.confirmedAbsent, true);
  assert.equal(rel.charged.amountMinor, 26);
  assert.equal(rel.releasedReservation.amountMinor, 0);
  assert.equal((await billing.balance("acc-s2")).available.amountMinor, 575);

  // 10. Start Gen2 -> reconcile -> bootstrap -> enroll receives Gen1 restoreUrl + restoreSha256!
  const g2Res = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/start`,
    { method: "POST", headers: authHeaders("start-g2") },
    runtimeEnv,
  );
  assert.equal(g2Res.status, 202);
  const g2 = await g2Res.json();
  for (const [query, key, status] of [
    ["", "stop-g1", 202],
    ["?generation=1", "late-stop", 409],
    ["?generation=2", "stop-g1", 409],
    ["?generation=1&generation=2", "bad-stop", 400],
  ] as const) {
    const response = await app.request(
      `/v1/dedicated-rental/services/${svc.serviceId}/stop${query}`,
      { method: "POST", headers: authHeaders(key) }, runtimeEnv,
    );
    assert.equal(response.status, status);
  }

  await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/reconcile`,
    { method: "POST", headers: authHeaders() },
    runtimeEnv,
  );
  await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/bootstrap`,
    { method: "POST", headers: authHeaders() },
    runtimeEnv,
  );

  const g2Enroll = await app.request(
    "/internal/dedicated-v1/enroll",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        allocationId: g2.allocationId,
        instanceId: g2.instanceId,
        enrollmentToken: lastBootstrapConfig!.enrollmentToken,
      }),
    },
    runtimeEnv,
  );
  assert.equal(g2Enroll.status, 200);
  const g2Enrolled = await g2Enroll.json();
  assert.equal(g2Enrolled.restoreSha256, worldSha);
  assert.ok(g2Enrolled.restoreUrl.includes(encodeURIComponent(blobKey)));
});

Deno.test("DedicatedV1Orchestrator syncs Cloudflare DNS on IP discovery, subdomain update and defers cleanup until permitted release", async () => {
  let clock = Date.parse("2026-12-12T10:00:00.000Z");
  let seq = 0;
  const store = new MemoryBillingStore();
  const billing = new BillingService(store, {
    currency: "USD",
    rates: [],
    now: () => new Date(clock),
    createId: (p) => `${p}_${++seq}`,
  });
  const dedicated = new DedicatedRentalV1Service(store, {
    currency: "USD",
    dnsBaseDomain: "play-staging.xmcl.app",
    now: () => new Date(clock),
    createId: (p) => `${p}_${++seq}`,
  });
  await billing.applyAdminOperation({
    operationId: "fund-dns-test",
    action: "balance_adjust",
    accountId: "acc-dns",
    amountMinor: 2000,
    reason: "test",
  });

  const dnsOps: Array<{ op: "upsert" | "delete"; fqdn: string; ip?: string }> = [];
  const fakeDns = {
    async upsertARecord(fqdn: string, ip: string) {
      dnsOps.push({ op: "upsert", fqdn, ip });
    },
    async deleteARecord(fqdn: string) {
      dnsOps.push({ op: "delete", fqdn });
    },
  };

  let instanceAlive = false;
  const fakeLightNode = {
    async submitCreateInstance() {
      instanceAlive = true;
      return { instanceId: "ecs-dns-1", asyncTaskUUID: "task-create-1" };
    },
    async getInstance(id: string) {
      if (!instanceAlive || id !== "ecs-dns-1") return undefined;
      return {
        id: "ecs-dns-1",
        name: "xmcl-d1-g1-test",
        status: "STARTED",
        pendingStatus: "NONE",
        address: "198.51.100.42",
      };
    },
    async listInstances() {
      if (!instanceAlive) return [];
      return [
        {
          id: "ecs-dns-1",
          name: "xmcl-d1-g1-test",
          status: "STARTED",
          pendingStatus: "NONE",
          address: "198.51.100.42",
        },
      ];
    },
    async submitReleaseInstance() {
      instanceAlive = false;
      return { asyncTaskUUID: "task-del-1" };
    },
  };

  const app = new Hono<AppEnv>();
  const fakeResolve = () =>
    Promise.resolve({
      sessions: {
        verify: () =>
          Promise.resolve({
            accountId: "acc-dns",
            sessionId: "sess-dns",
            scopes: ["account:read", "account:write"],
          }),
      },
    }) as any;

  const runtimeEnv = {
    MOT_V1_ENABLED: "true",
    MOT_V1_LIGHTNODE_IMAGE_UUID: "img-test",
    MOT_V1_LIGHTNODE_FIREWALL_UUID: "fw-test",
    MOT_V1_LIGHTNODE_SSH_KEY_UUID: "key-test",
    MOT_V1_DNS_BASE_DOMAIN: "play-staging.xmcl.app",
  } as any;

  app.route(
    "/",
    createDedicatedRentalV1Routes(dedicated, fakeResolve, {
      lightnode: fakeLightNode as any,
      dns: fakeDns,
      now: () => new Date(clock),
    }),
  );

  const authHeaders = (idemp?: string): Record<string, string> => ({
    authorization: "Bearer test-token",
    "content-type": "application/json",
    ...(idemp ? { "idempotency-key": idemp } : {}),
  });

  // 1. Offers endpoint includes dnsBaseDomain
  const offersRes = await app.request("/v1/dedicated-rental/offers", {
    headers: authHeaders(),
  });
  assert.equal(offersRes.status, 200);
  const offersBody = await offersRes.json();
  assert.equal(offersBody.dnsBaseDomain, "play-staging.xmcl.app");

  // 2. Create service with subdomain
  const createRes = await app.request(
    "/v1/dedicated-rental/services",
    {
      method: "POST",
      headers: authHeaders("dns-sub-1"),
      body: JSON.stringify({
        offerId: "together-camp-tpe",
        offerVersion: 1,
        name: "DNS Test",
        subdomain: "alpha-smp",
      }),
    },
    runtimeEnv,
  );
  assert.equal(createRes.status, 201);
  const svc = await createRes.json();
  assert.equal(svc.subdomain, "alpha-smp");
  assert.equal(svc.hostname, "alpha-smp.play-staging.xmcl.app");

  // 3. Start + reconcile -> upserts A record for alpha-smp.play-staging.xmcl.app
  const startRes = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/start`,
    { method: "POST", headers: authHeaders("dns-start-1") },
    runtimeEnv,
  );
  assert.equal(startRes.status, 202);

  const recRes = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/reconcile`,
    { method: "POST", headers: authHeaders() },
    runtimeEnv,
  );
  assert.equal(recRes.status, 200);
  assert.deepEqual(dnsOps, [
    { op: "upsert", fqdn: "alpha-smp.play-staging.xmcl.app", ip: "198.51.100.42" },
  ]);

  // 4. PUT /subdomain while active VM has IP -> upserts new hostname & deletes old hostname
  const renameRes = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/subdomain`,
    {
      method: "PUT",
      headers: authHeaders(),
      body: JSON.stringify({ subdomain: "beta-smp" }),
    },
    runtimeEnv,
  );
  assert.equal(renameRes.status, 200);
  const renamed = await renameRes.json();
  assert.equal(renamed.hostname, "beta-smp.play-staging.xmcl.app");
  assert.deepEqual(dnsOps.slice(1), [
    { op: "upsert", fqdn: "beta-smp.play-staging.xmcl.app", ip: "198.51.100.42" },
    { op: "delete", fqdn: "alpha-smp.play-staging.xmcl.app" },
  ]);

  // 5. Stop must not touch DNS before release
  const stopRes = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/stop`,
    { method: "POST", headers: authHeaders("dns-stop-1") },
    runtimeEnv,
  );
  assert.equal(stopRes.status, 202);
  assert.equal(dnsOps.length, 3);

  // 6. Customer-provided emergency flags cannot bypass the save gate.
  const relRes = await app.request(
    `/v1/dedicated-rental/services/${svc.serviceId}/release`,
    {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ forceEmergency: true }),
    },
    runtimeEnv,
  );
  assert.equal(relRes.status, 409);
  assert.equal(dnsOps.length, 3);
});
