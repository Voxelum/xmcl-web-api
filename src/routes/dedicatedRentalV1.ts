import { readStage } from "../readStage.ts";
import { lodge } from "../lodgeEvents.ts";
import { type Context, Hono } from "hono";
import { AccountError } from "../account.ts";
import { handleAccountError, jsonBody } from "../accountHttp.ts";
import { getAccountRuntime } from "../accountRuntime.ts";
import { getConfig } from "../config.ts";
import {
  createDedicatedRentalRuntime,
} from "../dedicatedRuntime.ts";
import {
  type DedicatedRentalV1Service,
  recommendDedicatedV1Region,
} from "../dedicatedRentalV1.ts";
import {
  DedicatedV1Orchestrator,
  type DedicatedV1RuntimeDeps,
  type DedicatedV1RuntimeEnv,
} from "../dedicatedV1Orchestrator.ts";
import { runDedicatedV1ScheduledSweep } from "../dedicatedV1Sweeper.ts";
import { MongoBillingStore } from "../ledger.ts";
import type { AccountRuntimeResolver } from "../middleware/xmclAuth.ts";
import { xmclAuth } from "../middleware/xmclAuth.ts";
import type { AppEnv } from "../types.ts";
import { requireIdempotencyKey } from "./billing.ts";

function requireAccountWrite(scopes: string[]) {
  if (!scopes.includes("account:write")) {
    throw new AccountError(403, "insufficient_scope");
  }
}

function resolveClientCountry(c: Context<AppEnv>): string | undefined {
  const cfCountry = (c.req.raw as { cf?: { country?: string } }).cf?.country;
  const raw = cfCountry ?? c.req.header("cf-ipcountry") ?? c.get("country");
  const normalized = raw?.trim().toUpperCase();
  if (!normalized || normalized === "XX" || normalized === "T1") {
    return undefined;
  }
  return normalized;
}

export function isMotV1Enabled(
  config: { MOT_V1_ENABLED?: string } | undefined,
): boolean {
  return config?.MOT_V1_ENABLED === "true";
}

function readAgentBearer(c: Context<AppEnv>): string {
  const auth = c.req.header("authorization") ?? "";
  if (!auth.startsWith("Bearer ") || auth.length <= 7) {
    throw new AccountError(401, "unauthorized");
  }
  return auth.slice("Bearer ".length);
}

function resolveRuntimeEnv(c: Context<AppEnv>): DedicatedV1RuntimeEnv {
  const cfg = getConfig(c);
  const rawEnv = (c.env ?? {}) as Record<string, unknown>;
  const pick = (key: keyof DedicatedV1RuntimeEnv): string | undefined => {
    const raw = rawEnv[key];
    if (typeof raw === "string" && raw.length > 0) return raw;
    const fromCfg = cfg[key as keyof typeof cfg];
    return typeof fromCfg === "string" ? fromCfg : undefined;
  };
  return {
    MOT_V1_ENABLED: pick("MOT_V1_ENABLED"),
    MOT_V1_COMPUTE_PROVIDER: pick("MOT_V1_COMPUTE_PROVIDER"),
    MOT_V1_AZURE_SUBSCRIPTION_ID: pick("MOT_V1_AZURE_SUBSCRIPTION_ID"),
    MOT_V1_AZURE_TENANT_ID: pick("MOT_V1_AZURE_TENANT_ID"),
    MOT_V1_AZURE_RESOURCE_GROUP: pick("MOT_V1_AZURE_RESOURCE_GROUP"),
    MOT_V1_AZURE_CLIENT_ID: (rawEnv.MOT_V1_AZURE_CLIENT_ID ??
      cfg.MOT_V1_AZURE_CLIENT_ID) as DedicatedV1RuntimeEnv[
        "MOT_V1_AZURE_CLIENT_ID"
      ],
    MOT_V1_AZURE_CLIENT_SECRET: (rawEnv.MOT_V1_AZURE_CLIENT_SECRET ??
      cfg.MOT_V1_AZURE_CLIENT_SECRET) as DedicatedV1RuntimeEnv[
        "MOT_V1_AZURE_CLIENT_SECRET"
      ],
    MOT_V1_AZURE_ACCESS_TOKEN: (rawEnv.MOT_V1_AZURE_ACCESS_TOKEN ??
      cfg.MOT_V1_AZURE_ACCESS_TOKEN) as DedicatedV1RuntimeEnv[
        "MOT_V1_AZURE_ACCESS_TOKEN"
      ],
    MOT_V1_AZURE_CONTAINER_IMAGE: pick("MOT_V1_AZURE_CONTAINER_IMAGE"),
    MOT_V1_AZURE_ACR_SERVER: pick("MOT_V1_AZURE_ACR_SERVER"),
    MOT_V1_AZURE_ACR_USERNAME: pick("MOT_V1_AZURE_ACR_USERNAME"),
    MOT_V1_AZURE_ACR_PASSWORD: (rawEnv.MOT_V1_AZURE_ACR_PASSWORD ??
      cfg.MOT_V1_AZURE_ACR_PASSWORD) as DedicatedV1RuntimeEnv[
        "MOT_V1_AZURE_ACR_PASSWORD"
      ],
    MOT_V1_AZURE_REGION_MAP_JSON: pick("MOT_V1_AZURE_REGION_MAP_JSON"),
    LIGHTNODE_API_TOKEN: (rawEnv.LIGHTNODE_API_TOKEN ??
      cfg.LIGHTNODE_API_TOKEN) as DedicatedV1RuntimeEnv["LIGHTNODE_API_TOKEN"],
    XMCL_AZURE_BLOB_ENDPOINT: pick("XMCL_AZURE_BLOB_ENDPOINT"),
    XMCL_AZURE_BLOB_CONTAINER: pick("XMCL_AZURE_BLOB_CONTAINER"),
    XMCL_AZURE_STORAGE_ACCOUNT_NAME: pick("XMCL_AZURE_STORAGE_ACCOUNT_NAME"),
    XMCL_AZURE_STORAGE_ACCOUNT_KEY: (rawEnv.XMCL_AZURE_STORAGE_ACCOUNT_KEY ??
      cfg.XMCL_AZURE_STORAGE_ACCOUNT_KEY) as DedicatedV1RuntimeEnv[
        "XMCL_AZURE_STORAGE_ACCOUNT_KEY"
      ],
    MOT_V1_AZURE_BLOB_REGIONS_JSON: pick("MOT_V1_AZURE_BLOB_REGIONS_JSON"),
    MOT_V1_AZURE_BLOB_REGION_KEYS_JSON: (rawEnv
      .MOT_V1_AZURE_BLOB_REGION_KEYS_JSON ??
      cfg.MOT_V1_AZURE_BLOB_REGION_KEYS_JSON) as DedicatedV1RuntimeEnv[
        "MOT_V1_AZURE_BLOB_REGION_KEYS_JSON"
      ],
    MOT_V1_BLOB_PREFIX: pick("MOT_V1_BLOB_PREFIX"),
    MOT_V1_SSH_PRIVATE_KEY: (rawEnv.MOT_V1_SSH_PRIVATE_KEY ??
      cfg.MOT_V1_SSH_PRIVATE_KEY) as DedicatedV1RuntimeEnv[
        "MOT_V1_SSH_PRIVATE_KEY"
      ],
    MOT_V1_SSH_PRIVATE_KEY_B64: (rawEnv.MOT_V1_SSH_PRIVATE_KEY_B64 ??
      cfg.MOT_V1_SSH_PRIVATE_KEY_B64) as DedicatedV1RuntimeEnv[
        "MOT_V1_SSH_PRIVATE_KEY_B64"
      ],
    MOT_V1_LIGHTNODE_IMAGE_UUID: pick("MOT_V1_LIGHTNODE_IMAGE_UUID"),
    MOT_V1_LIGHTNODE_FIREWALL_UUID: pick("MOT_V1_LIGHTNODE_FIREWALL_UUID"),
    MOT_V1_LIGHTNODE_SSH_KEY_UUID: pick("MOT_V1_LIGHTNODE_SSH_KEY_UUID"),
    MOT_V1_LIGHTNODE_REGION_PROFILES_JSON: pick(
      "MOT_V1_LIGHTNODE_REGION_PROFILES_JSON",
    ),
    MOT_V1_OFFERS_OVERRIDE_JSON: pick("MOT_V1_OFFERS_OVERRIDE_JSON"),
    MOT_V1_AGENT_BLOB_KEY: pick("MOT_V1_AGENT_BLOB_KEY"),
    MOT_V1_AGENT_SHA256: pick("MOT_V1_AGENT_SHA256"),
    MOT_V1_SERVER_JAR_URL: pick("MOT_V1_SERVER_JAR_URL"),
    MOT_V1_SERVER_JAR_SHA256: pick("MOT_V1_SERVER_JAR_SHA256"),
    MOT_V1_CONTROL_PLANE_URL: pick("MOT_V1_CONTROL_PLANE_URL"),
    MOT_V1_DNS_BASE_DOMAIN: pick("MOT_V1_DNS_BASE_DOMAIN"),
    CLOUDFLARE_DNS_API_TOKEN: (rawEnv.CLOUDFLARE_DNS_API_TOKEN ??
      cfg.CLOUDFLARE_DNS_API_TOKEN) as DedicatedV1RuntimeEnv[
        "CLOUDFLARE_DNS_API_TOKEN"
      ],
    CLOUDFLARE_DNS_ZONE_ID: pick("CLOUDFLARE_DNS_ZONE_ID"),
    CURSEFORGE_API_KEY: (rawEnv.CURSEFORGE_API_KEY ??
      rawEnv.CURSEFORGE_KEY ??
      cfg.CURSEFORGE_KEY) as DedicatedV1RuntimeEnv["CURSEFORGE_API_KEY"],
  };
}

export function createDedicatedRentalV1Routes(
  injected?: DedicatedRentalV1Service,
  resolve: AccountRuntimeResolver = getAccountRuntime,
  orchestratorDeps?: DedicatedV1RuntimeDeps,
) {
  const app = new Hono<AppEnv>();
  app.onError(handleAccountError);

  const requireEnabled = async (
    c: Context<AppEnv>,
    next: () => Promise<void>,
  ) => {
    if (
      !injected &&
      !c.var.dedicatedRentalV1 &&
      !isMotV1Enabled(getConfig(c))
    ) {
      throw new AccountError(404, "not_found");
    }
    await next();
  };

  app.use("/v1/dedicated-rental/*", requireEnabled);
  app.use("/internal/dedicated-v1/*", requireEnabled);

  app.use("/v1/dedicated-rental/*", xmclAuth(["account:read"], resolve));

  app.get("/v1/dedicated-rental/offers", async (c) => {
    // The catalog depends only on validated configuration. Never put this
    // storage-free service into the context used by stateful routes.
    const svc = injected ?? c.var.dedicatedRentalV1 ??
      createDedicatedRentalRuntime({
        read() { throw new Error("Catalog cannot read billing state"); },
        transaction() { throw new Error("Catalog cannot mutate billing state"); },
      }, resolveRuntimeEnv(c), {
        currency: getConfig(c).BILLING_CURRENCY ?? "USD",
      }).service;
    const catalog = svc.listOffers();
    const clientCountry = resolveClientCountry(c);
    const recommendedRegionCode = recommendDedicatedV1Region({
      countryCode: clientCountry,
      offers: catalog.offers,
    });
    return c.json({
      ...catalog,
      recommendedRegionCode,
      ...(clientCountry ? { clientCountry } : {}),
    });
  });

  app.get("/v1/dedicated-rental/services", async (c) => {
    const svc = await readStage("services", "runtime", () => serviceFor(c, injected));
    return c.json(await readStage("services", "read", () =>
      svc.listServices(c.get("xmclPrincipal")!.accountId)
    ));
  });

  app.post("/v1/dedicated-rental/services", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const body = await jsonBody(c);
    if (
      typeof body.offerId !== "string" ||
      typeof body.offerVersion !== "number" ||
      (body.name !== undefined && typeof body.name !== "string") ||
      (body.subdomain !== undefined && typeof body.subdomain !== "string")
    ) {
      throw new AccountError(422, "dedicated_invalid_purchase");
    }
    const svc = await serviceFor(c, injected);
    const created = await svc.createService({
      accountId: principal.accountId,
      offerId: body.offerId,
      offerVersion: body.offerVersion,
      name: body.name,
      subdomain: body.subdomain,
      idempotencyKey: requireIdempotencyKey(c),
    });
    return c.json(created, 201);
  });

  app.get("/v1/dedicated-rental/services/:serviceId", async (c) => {
    const svc = await serviceFor(c, injected);
    return c.json(
      await svc.getService(
        c.get("xmclPrincipal")!.accountId,
        c.req.param("serviceId"),
      ),
    );
  });

  app.get(
    "/v1/dedicated-rental/services/:serviceId/funding-link",
    async (c) => {
      const svc = await serviceFor(c, injected);
      return c.json(
        await svc.getFundingLink(
          c.get("xmclPrincipal")!.accountId,
          c.req.param("serviceId"),
        ),
      );
    },
  );

  app.post(
    "/v1/dedicated-rental/services/:serviceId/funding-link",
    async (c) => {
      const principal = c.get("xmclPrincipal")!;
      requireAccountWrite(principal.scopes);
      let body: Record<string, unknown> = {};
      try {
        body = await jsonBody(c);
      } catch {
        // Optional empty body
      }
      const svc = await serviceFor(c, injected);
      return c.json(
        await svc.enableFundingLink({
          accountId: principal.accountId,
          serviceId: c.req.param("serviceId"),
          idempotencyKey: requireIdempotencyKey(c),
          rotate: body.rotate === true,
        }),
        201,
      );
    },
  );

  app.delete(
    "/v1/dedicated-rental/services/:serviceId/funding-link",
    async (c) => {
      const principal = c.get("xmclPrincipal")!;
      requireAccountWrite(principal.scopes);
      const svc = await serviceFor(c, injected);
      return c.json(
        await svc.disableFundingLink({
          accountId: principal.accountId,
          serviceId: c.req.param("serviceId"),
          idempotencyKey: requireIdempotencyKey(c),
        }),
      );
    },
  );

  app.patch("/v1/dedicated-rental/services/:serviceId", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const body = await jsonBody(c);
    const svc = await serviceFor(c, injected);
    const settingsObj =
      body.serverSettings && typeof body.serverSettings === "object"
        ? body.serverSettings as Record<string, unknown>
        : body;
    const serverSettings: Record<string, unknown> = {};
    for (
      const key of [
        "onlineMode",
        "motd",
        "maxPlayers",
        "viewDistance",
        "difficulty",
        "gamemode",
        "pvp",
        "whitelistEnabled",
      ]
    ) {
      if (settingsObj[key] !== undefined) {
        serverSettings[key] = settingsObj[key];
      }
    }
    const updated = await svc.updateServiceSettings({
      accountId: principal.accountId,
      serviceId: c.req.param("serviceId"),
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(typeof body.idleAutoStopMinutes === "number"
        ? { idleAutoStopMinutes: body.idleAutoStopMinutes }
        : {}),
      ...(Object.keys(serverSettings).length > 0 ? { serverSettings } : {}),
    });
    return c.json(updated);
  });

  app.post("/v1/dedicated-rental/services/:serviceId/cancel", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const svc = await serviceFor(c, injected);
    const serviceId = c.req.param("serviceId");
    const cancelled = await svc.cancelService({
      accountId: principal.accountId,
      serviceId,
    });
    // Cancellation already released the name. Even the first response may
    // race a new owner; never schedule a hostname-only delete here.
    return c.json(cancelled.service);
  });

  app.get(
    "/v1/dedicated-rental/services/:serviceId/world/download",
    async (c) => {
      const principal = c.get("xmclPrincipal")!;
      const svc = await serviceFor(c, injected);
      const orch = orchestratorFor(c, svc, orchestratorDeps);
      const source = c.req.query("source") ?? "canonical";
      if (source !== "canonical" && source !== "recovery" && source !== "previous") {
        throw new AccountError(400, "invalid_snapshot_source");
      }
      return c.json(
        await orch.getWorldDownloadUrl({
          accountId: principal.accountId,
          serviceId: c.req.param("serviceId"),
          source,
        }),
      );
    },
  );

  app.post("/v1/dedicated-rental/services/:serviceId/world/recovery/select", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const body = await jsonBody(c);
    if (body.acknowledgeUnverifiedWorld !== true || typeof body.revisionId !== "string" ||
      !body.revisionId || typeof body.expectedGeneration !== "number" ||
      !Number.isSafeInteger(body.expectedGeneration)) {
      throw new AccountError(400, "recovery_confirmation_required");
    }
    const svc = await serviceFor(c, injected);
    return c.json(await orchestratorFor(c, svc, orchestratorDeps).selectRecoverySnapshot({
      accountId: principal.accountId,
      serviceId: c.req.param("serviceId"),
      expectedGeneration: body.expectedGeneration,
      revisionId: body.revisionId,
    }));
  });

  app.post(
    "/v1/dedicated-rental/services/:serviceId/world/reset",
    async (c) => {
      const principal = c.get("xmclPrincipal")!;
      requireAccountWrite(principal.scopes);
      const svc = await serviceFor(c, injected);
      return c.json(
        await svc.resetServiceWorld({
          accountId: principal.accountId,
          serviceId: c.req.param("serviceId"),
        }),
      );
    },
  );

  app.post(
    "/v1/dedicated-rental/services/:serviceId/world/upload/prepare",
    async (c) => {
      const principal = c.get("xmclPrincipal")!;
      requireAccountWrite(principal.scopes);
      const body = await jsonBody(c);
      if (
        typeof body.sha256 !== "string" ||
        typeof body.sizeBytes !== "number"
      ) {
        throw new AccountError(422, "invalid_world_upload_metadata");
      }
      const svc = await serviceFor(c, injected);
      const orch = orchestratorFor(c, svc, orchestratorDeps);
      return c.json(
        await orch.prepareWorldUpload({
          accountId: principal.accountId,
          serviceId: c.req.param("serviceId"),
          sha256: body.sha256,
          sizeBytes: body.sizeBytes,
        }),
      );
    },
  );

  app.post(
    "/v1/dedicated-rental/services/:serviceId/world/upload/commit",
    async (c) => {
      const principal = c.get("xmclPrincipal")!;
      requireAccountWrite(principal.scopes);
      const body = await jsonBody(c);
      if (typeof body.uploadId !== "string" || !body.uploadId.trim()) {
        throw new AccountError(422, "invalid_world_upload_metadata");
      }
      const svc = await serviceFor(c, injected);
      const orch = orchestratorFor(c, svc, orchestratorDeps);
      return c.json(
        await orch.commitWorldUpload({
          accountId: principal.accountId,
          serviceId: c.req.param("serviceId"),
          uploadId: body.uploadId.trim(),
        }),
      );
    },
  );

  app.get("/v1/dedicated-rental/services/:serviceId/console", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    const svc = await serviceFor(c, injected);
    return c.json(
      await svc.getServiceConsole(
        principal.accountId,
        c.req.param("serviceId"),
      ),
    );
  });

  app.get("/v1/dedicated-rental/services/:serviceId/diagnostics", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    const svc = await serviceFor(c, injected);
    return c.json(
      await svc.getServiceDiagnostics(
        principal.accountId,
        c.req.param("serviceId"),
      ),
    );
  });

  app.post("/v1/dedicated-rental/services/:serviceId/console", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const body = await jsonBody(c);
    if (typeof body.command !== "string") {
      throw new AccountError(422, "invalid_console_command");
    }
    const svc = await serviceFor(c, injected);
    const queued = await svc.enqueueConsoleCommand({
      accountId: principal.accountId,
      serviceId: c.req.param("serviceId"),
      command: body.command,
    });
    return c.json(queued, 202);
  });

  app.put("/v1/dedicated-rental/services/:serviceId/subdomain", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const body = await jsonBody(c);
    if (typeof body.subdomain !== "string") {
      throw new AccountError(422, "invalid_subdomain");
    }
    const svc = await serviceFor(c, injected);
    const updated = await svc.updateServiceSubdomain({
      reserveDnsCleanup: true,
      accountId: principal.accountId,
      serviceId: c.req.param("serviceId"),
      subdomain: body.subdomain,
    });
    const alloc = updated.activeAllocation;
    if (
      alloc?.ip &&
      (alloc.stage === "bootstrapping" ||
        alloc.stage === "enrolled" ||
        alloc.stage === "ready")
    ) {
      const orch = orchestratorFor(c, svc, orchestratorDeps);
      await orch.syncDnsSubdomainChange({
        previousHostname: updated.cleanupReserved ? updated.previousHostname : undefined,
        nextHostname: updated.nextHostname,
        ip: alloc.ip,
      });
      if (updated.cleanupReserved) await svc.finishDnsCleanup(updated.service.serviceId);
    }
    return c.json(updated.service);
  });

  // Prepare an Azure Blob PUT SAS URL for uploading a lean `.xmcl-server-bundle` ZIP
  // (configs + non-distributable fallback mods; official Modrinth/CurseForge mods are
  // downloaded directly by the VM Agent at boot).
  app.post(
    "/v1/dedicated-rental/services/:serviceId/bundle/prepare",
    async (c) => {
      const principal = c.get("xmclPrincipal")!;
      requireAccountWrite(principal.scopes);
      const body = await jsonBody(c);
      if (
        typeof body.sha256 !== "string" ||
        typeof body.sizeBytes !== "number"
      ) {
        lodge("bundle_prepare_failed", { reason: "invalid_bundle_metadata" });
        throw new AccountError(422, "invalid_bundle_metadata");
      }
      const svc = await serviceFor(c, injected);
      const orch = orchestratorFor(c, svc, orchestratorDeps);
      return c.json(
        await orch.prepareLeanBundleUpload({
          accountId: principal.accountId,
          serviceId: c.req.param("serviceId"),
          sha256: body.sha256,
          sizeBytes: body.sizeBytes,
        }),
      );
    },
  );

  // Configure Minecraft version, loader (vanilla/fabric/forge/neoforge), official
  // remote mods (Modrinth/CurseForge IDs resolved server-side), and optional lean bundle.
  app.put("/v1/dedicated-rental/services/:serviceId/modpack", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const body = await jsonBody(c);
    const loaderKind = body.loaderKind;
    if (
      typeof body.minecraftVersion !== "string" ||
      (loaderKind !== "vanilla" &&
        loaderKind !== "fabric" &&
        loaderKind !== "forge" &&
        loaderKind !== "neoforge" &&
        loaderKind !== "paper" &&
        loaderKind !== "quilt")
    ) {
      throw new AccountError(422, "invalid_modpack_config");
    }
    const rawMods = Array.isArray(body.remoteMods) ? body.remoteMods : [];
    const remoteMods = rawMods.map((m: unknown) => {
      if (!m || typeof m !== "object") {
        throw new AccountError(422, "invalid_remote_mod");
      }
      const rec = m as Record<string, unknown>;
      if (
        (rec.provider !== "modrinth" && rec.provider !== "curseforge") ||
        typeof rec.projectId !== "string" ||
        typeof rec.fileId !== "string" ||
        typeof rec.path !== "string"
      ) {
        throw new AccountError(422, "invalid_remote_mod");
      }
      return {
        provider: rec.provider as "modrinth" | "curseforge",
        projectId: rec.projectId,
        fileId: rec.fileId,
        path: rec.path,
        ...(typeof rec.filename === "string" ? { filename: rec.filename } : {}),
        ...(typeof rec.sha256 === "string" ? { sha256: rec.sha256 } : {}),
      };
    });

    const svc = await serviceFor(c, injected);
    const orch = orchestratorFor(c, svc, orchestratorDeps);
    const updated = await orch.configureServiceModpack({
      accountId: principal.accountId,
      serviceId: c.req.param("serviceId"),
      minecraftVersion: body.minecraftVersion,
      loaderKind,
      loaderVersion: typeof body.loaderVersion === "string"
        ? body.loaderVersion
        : undefined,
      remoteMods,
      bundleId: typeof body.bundleId === "string" ? body.bundleId : undefined,
      onlineMode: typeof body.onlineMode === "boolean"
        ? body.onlineMode
        : undefined,
      motd: typeof body.motd === "string" ? body.motd : undefined,
      maxPlayers: typeof body.maxPlayers === "number"
        ? body.maxPlayers
        : undefined,
      viewDistance: typeof body.viewDistance === "number"
        ? body.viewDistance
        : undefined,
    });
    return c.json(updated);
  });

  app.post("/v1/dedicated-rental/services/:serviceId/start", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const svc = await serviceFor(c, injected);
    const allocation = await svc.startService({
      accountId: principal.accountId,
      serviceId: c.req.param("serviceId"),
      idempotencyKey: requireIdempotencyKey(c),
    });

    // If compute provisioning is configured (Azure ACI, LightNode, or injected in tests), submit create immediately.
    const orch = orchestratorFor(c, svc, orchestratorDeps);
    if (await orch.hasProvisioningConfigured()) {
      const origin = new URL(c.req.url).origin;
      const receipt = await orch.provisionAllocation(
        allocation.allocationId,
        origin,
      );
      return c.json(
        {
          ...allocation,
          instanceId: receipt.instanceId,
          createTaskUUID: receipt.createTaskUUID,
        },
        202,
      );
    }
    return c.json(allocation, 202);
  });

  app.post("/v1/dedicated-rental/services/:serviceId/reconcile", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const svc = await serviceFor(c, injected);
    const { activeAllocation } = await svc.getService(
      principal.accountId,
      c.req.param("serviceId"),
    );
    if (!activeAllocation) {
      throw new AccountError(409, "dedicated_no_active_allocation");
    }
    const orch = orchestratorFor(c, svc, orchestratorDeps);
    return c.json(
      await orch.reconcileAllocation(activeAllocation.allocationId),
    );
  });

  app.post("/v1/dedicated-rental/services/:serviceId/bootstrap", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const svc = await serviceFor(c, injected);
    const { activeAllocation } = await svc.getService(
      principal.accountId,
      c.req.param("serviceId"),
    );
    if (!activeAllocation) {
      throw new AccountError(409, "dedicated_no_active_allocation");
    }
    const orch = orchestratorFor(c, svc, orchestratorDeps);
    const origin = new URL(c.req.url).origin;
    return c.json(
      await orch.bootstrapAllocation(activeAllocation.allocationId, origin),
    );
  });

  app.post("/v1/dedicated-rental/services/:serviceId/stop", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const generations = c.req.queries("generation") ?? [];
    const generation = generations.length ? Number(generations[0]) : undefined;
    if (generation !== undefined && (generations.length !== 1 ||
      !/^[1-9]\d*$/.test(generations[0]) || !Number.isSafeInteger(generation))) {
      throw new AccountError(400, "invalid_generation");
    }
    const idempotencyKey = requireIdempotencyKey(c);
    const svc = await measureDedicated("stop.init", () => serviceFor(c, injected));
    const allocation = await measureDedicated("stop.commit", () => svc.stopService({
      accountId: principal.accountId,
      serviceId: c.req.param("serviceId"),
      generation,
      idempotencyKey,
    }));
    // releaseAllocation removes DNS before provider deletion. A replay here could
    // otherwise delete a newer generation's hostname, or fail after commit.
    return c.json(allocation, 202);
  });

  app.post("/v1/dedicated-rental/services/:serviceId/release", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const svc = await serviceFor(c, injected);
    const { activeAllocation } = await svc.getService(
      principal.accountId,
      c.req.param("serviceId"),
    );
    if (!activeAllocation) {
      throw new AccountError(409, "dedicated_no_active_allocation");
    }
    // Never accept a customer-supplied save bypass, including from older clients.
    const orch = orchestratorFor(c, svc, orchestratorDeps);
    return c.json(await orch.releaseAllocation(activeAllocation.allocationId));
  });

  // Allowlisted / staging operator trigger for the scheduled orphan & expired-lease sweeper.
  app.post("/v1/dedicated-rental/sweep", async (c) => {
    const principal = c.get("xmclPrincipal")!;
    requireAccountWrite(principal.scopes);
    const cfg = getConfig(c);
    if (cfg.XMCL_DEPLOYMENT_ENVIRONMENT === "production") {
      throw new AccountError(403, "sweep_manual_trigger_staging_only");
    }
    const svc = await serviceFor(c, injected);
    const runtimeEnv = resolveRuntimeEnv(c);
    const orch = orchestratorFor(c, svc, orchestratorDeps);
    const sweep = await runDedicatedV1ScheduledSweep(
      svc,
      orch,
      runtimeEnv,
      orchestratorDeps,
    );
    return c.json(sweep);
  });

  // Outbound Agent HTTPS endpoints under /internal/dedicated-v1/*
  for (const prefix of ["/internal/dedicated-v1"]) {
    app.post(`${prefix}/enroll`, async (c) => {
      const body = await jsonBody(c);
      if (
        typeof body.allocationId !== "string" ||
        typeof body.instanceId !== "string" ||
        typeof body.enrollmentToken !== "string"
      ) {
        throw new AccountError(401, "invalid_enrollment");
      }
      const svc = await serviceFor(c, injected);
      const orch = orchestratorFor(c, svc, orchestratorDeps);
      return c.json(
        await orch.enrollAgent({
          allocationId: body.allocationId,
          instanceId: body.instanceId,
          enrollmentToken: body.enrollmentToken,
        }),
      );
    });

    app.post(`${prefix}/ready`, async (c) => {
      const token = readAgentBearer(c);
      const svc = await serviceFor(c, injected);
      const orch = orchestratorFor(c, svc, orchestratorDeps);
      await orch.markAgentReady(token);
      return c.json({ ok: true });
    });

    app.post(`${prefix}/heartbeat`, async (c) => {
      const token = readAgentBearer(c);
      const body = await c.req.json().catch(() => ({})) as Record<
        string,
        unknown
      >;
      const svc = await measureDedicated("heartbeat.init", () => serviceFor(c, injected));
      return c.json(
        await measureDedicated("heartbeat.commit", () => svc.agentHeartbeat(token, {
          consoleLines: Array.isArray(body.consoleLines)
            ? body.consoleLines.filter((l): l is string =>
              typeof l === "string"
            )
            : undefined,
          ackedCommandIds: Array.isArray(body.ackedCommandIds)
            ? body.ackedCommandIds.filter((id): id is string =>
              typeof id === "string"
            )
            : undefined,
          onlinePlayers: typeof body.onlinePlayers === "number"
            ? body.onlinePlayers
            : undefined,
          onlinePlayerNames: Array.isArray(body.onlinePlayerNames)
            ? body.onlinePlayerNames.filter((n): n is string =>
              typeof n === "string"
            )
            : undefined,
          stopReason: typeof body.stopReason === "string"
            ? body.stopReason
            : undefined,
        })),
      );
    });

    app.post(`${prefix}/stopping`, async (c) => {
      const token = readAgentBearer(c);
      const body = await jsonBody(c);
      if (typeof body.stopReason !== "string" || !body.stopReason.trim()) {
        throw new AccountError(400, "invalid_stop_reason");
      }
      const svc = await serviceFor(c, injected);
      return c.json(await svc.reportAgentStopping(token, body.stopReason, body.saveFailed === true));
    });

    app.post(`${prefix}/failed`, async (c) => {
      const token = readAgentBearer(c);
      const body = await c.req.json().catch(() => ({})) as Record<
        string,
        unknown
      >;
      const svc = await serviceFor(c, injected);
      return c.json(
        await svc.reportAgentFailure(token, {
          jvmNeverStarted: body.jvmNeverStarted === true,
          error: typeof body.error === "string"
            ? body.error
            : "agent_startup_failed",
          consoleLines: Array.isArray(body.consoleLines)
            ? body.consoleLines.filter((l): l is string =>
              typeof l === "string"
            )
            : undefined,
          diagnostics: body.diagnostics,
        }),
      );
    });

    app.post(`${prefix}/diagnostics`, async (c) => {
      const token = readAgentBearer(c);
      const body = await c.req.json().catch(() => ({})) as Record<
        string,
        unknown
      >;
      const svc = await serviceFor(c, injected);
      return c.json(
        await svc.reportAgentDiagnostics(token, {
          allocationId: typeof body.allocationId === "string"
            ? body.allocationId
            : undefined,
          reason: typeof body.reason === "string" ? body.reason : undefined,
          error: typeof body.error === "string" ? body.error : undefined,
          consoleLines: Array.isArray(body.consoleLines)
            ? body.consoleLines.filter((l): l is string =>
              typeof l === "string"
            )
            : undefined,
          diagnostics: body.diagnostics,
        }),
      );
    });

    app.post(`${prefix}/snapshot/prepare`, async (c) => {
      const token = readAgentBearer(c);
      const body = await jsonBody(c);
      if (
        typeof body.sha256 !== "string" ||
        typeof body.sizeBytes !== "number" ||
        (body.recoveryOnly !== undefined && typeof body.recoveryOnly !== "boolean")
      ) {
        throw new AccountError(400, "invalid_snapshot_metadata");
      }
      const svc = await serviceFor(c, injected);
      const orch = orchestratorFor(c, svc, orchestratorDeps);
      return c.json(
        await orch.prepareAgentSnapshot({
          agentToken: token,
          sha256: body.sha256,
          sizeBytes: body.sizeBytes,
          recoveryOnly: body.recoveryOnly,
          stopReason: typeof body.stopReason === "string" ? body.stopReason : undefined,
        }),
      );
    });

    app.post(`${prefix}/snapshot/commit`, async (c) => {
      const token = readAgentBearer(c);
      const body = await jsonBody(c);
      if (
        typeof body.revisionId !== "string" ||
        typeof body.sha256 !== "string" ||
        typeof body.sizeBytes !== "number" ||
        (body.recoveryOnly !== undefined && typeof body.recoveryOnly !== "boolean")
      ) {
        throw new AccountError(400, "invalid_snapshot_metadata");
      }
      const svc = await serviceFor(c, injected);
      const orch = orchestratorFor(c, svc, orchestratorDeps);
      const result = await orch.commitAgentSnapshot({
        agentToken: token,
        revisionId: body.revisionId,
        sha256: body.sha256,
        sizeBytes: body.sizeBytes,
        recoveryOnly: body.recoveryOnly,
        stopReason: typeof body.stopReason === "string" ? body.stopReason : undefined,
      });
      return c.json("recoveryOnly" in result
        ? { ok: true, recoveryRevisionId: result.recoveryRevisionId, recoveryOnly: true }
        : { ok: true, canonicalRevisionId: result.canonicalRevisionId });
    });
  }

  return app;
}

function orchestratorFor(
  c: Context<AppEnv>,
  service: DedicatedRentalV1Service,
  deps?: DedicatedV1RuntimeDeps,
): DedicatedV1Orchestrator {
  return new DedicatedV1Orchestrator(service, resolveRuntimeEnv(c), deps);
}

async function serviceFor(
  c: Context<AppEnv>,
  injected?: DedicatedRentalV1Service,
): Promise<DedicatedRentalV1Service> {
  const existing = injected ?? c.var.dedicatedRentalV1;
  if (existing) return existing;
  const config = getConfig(c);
  if (!isMotV1Enabled(config)) {
    throw new AccountError(404, "not_found");
  }
  const db = await c.get("getDb")();
  const runtimeEnv = resolveRuntimeEnv(c);
  const { service } = createDedicatedRentalRuntime(db, runtimeEnv, {
    currency: config.BILLING_CURRENCY ?? "USD",
  });
  c.set("dedicatedRentalV1", service);
  return service;
}

export default createDedicatedRentalV1Routes();

// Per-isolate rate limit. No URLs, request data, identifiers or exception strings.
let nextDedicatedWarning = 0;
async function measureDedicated<T>(
  phase: "stop.init" | "stop.commit" | "heartbeat.init" | "heartbeat.commit",
  run: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  let failed = false;
  try {
    return await run();
  } catch (error) {
    failed = !(error instanceof AccountError);
    throw error;
  } finally {
    const now = Date.now();
    const elapsedMs = now - start;
    if ((failed || elapsedMs >= 2000) && now >= nextDedicatedWarning) {
      nextDedicatedWarning = now + 30000;
      console.warn("dedicated_latency", { phase, elapsedMs, failed });
    }
  }
}
