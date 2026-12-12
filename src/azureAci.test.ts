import {
  assert,
  assertEquals,
  assertRejects,
} from "jsr:@std/assert@1";
import {
  AzureAciComputeProvider,
  AzureAciError,
  mapAzureAciStatus,
  resolveAzureAciLocation,
  sanitizeAciContainerGroupName,
} from "./azureAci.ts";
import {
  type LightNodeComputeClient,
  LightNodeComputeProvider,
} from "./dedicatedComputeProvider.ts";
import type { LightNodeInstance } from "./lightnode.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

Deno.test("AzureAciComputeProvider: OAuth2 token acquisition and in-memory caching + refresh", async () => {
  let currentTimeMs = 1_700_000_000_000;
  let tokenCalls = 0;
  let getCalls = 0;

  const mockFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : input.url;

    if (url.includes("/oauth2/v2.0/token")) {
      tokenCalls += 1;
      assertEquals(init?.method, "POST");
      const bodyStr = String(init?.body ?? "");
      assert(bodyStr.includes("grant_type=client_credentials"));
      assert(bodyStr.includes("client_id=test-client-id"));
      assert(bodyStr.includes("client_secret=test-client-secret"));
      assert(
        bodyStr.includes(
          encodeURIComponent("https://management.azure.com/.default"),
        ),
      );
      return Promise.resolve(
        jsonResponse({
          access_token: `tok-${tokenCalls}`,
          expires_in: 300,
        }),
      );
    }

    getCalls += 1;
    const authHeader = new Headers(init?.headers).get("Authorization");
    assertEquals(authHeader, `Bearer tok-${tokenCalls}`);
    return Promise.resolve(
      jsonResponse({
        name: "xmcl-d1-g1-a1",
        location: "taiwannorth",
        tags: { "xmcl-region": "cn-taiwan-2" },
        properties: {
          provisioningState: "Succeeded",
          instanceView: { state: "Running" },
          ipAddress: { ip: "20.1.2.3", ports: [{ protocol: "TCP", port: 25565 }] },
        },
      }),
    );
  };

  const provider = new AzureAciComputeProvider({
    subscriptionId: "sub-123",
    resourceGroup: "rg-xmcl",
    containerImage: "ghcr.io/voxelum/xmcl-dedicated-agent:latest",
    tenantId: "tenant-abc",
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    fetch: mockFetch,
    now: () => currentTimeMs,
  });

  assertEquals(provider.kind, "azure-aci");
  assertEquals(provider.bootstrapMode, "container-env");

  // First call fetches token
  const first = await provider.getInstance("xmcl-d1-g1-a1");
  assertEquals(first?.status, "RUNNING");
  assertEquals(tokenCalls, 1);
  assertEquals(getCalls, 1);

  // Second call 100s later reuses cached token (300s TTL - 60s buffer = 240s)
  currentTimeMs += 100_000;
  await provider.getInstance("xmcl-d1-g1-a1");
  assertEquals(tokenCalls, 1);
  assertEquals(getCalls, 2);

  // Third call at 250s (within 60s expiry buffer) refreshes token
  currentTimeMs += 150_000;
  await provider.getInstance("xmcl-d1-g1-a1");
  assertEquals(tokenCalls, 2);
  assertEquals(getCalls, 3);
});

Deno.test("AzureAciComputeProvider: createInstance sends PUT with secureValue, region mapping, ACR credentials, and restartPolicy Never", async () => {
  let capturedUrl = "";
  let capturedMethod = "";
  let capturedBody: Record<string, unknown> | undefined;

  const mockFetch: typeof fetch = (input, init) => {
    capturedUrl = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : input.url;
    capturedMethod = init?.method ?? "GET";
    capturedBody = JSON.parse(String(init?.body ?? "{}"));
    return Promise.resolve(
      jsonResponse(
        {
          name: "xmcl-d1-g1-test",
          location: "taiwannorth",
          properties: {
            provisioningState: "Creating",
            ipAddress: {
              ip: "20.187.10.5",
              type: "Public",
              ports: [{ protocol: "TCP", port: 25565 }],
            },
          },
        },
        201,
      ),
    );
  };

  const provider = new AzureAciComputeProvider({
    subscriptionId: "sub-123",
    resourceGroup: "rg-xmcl",
    containerImage: "xmclacr.azurecr.io/xmcl-dedicated-agent:v1",
    accessToken: "static-test-token",
    registryCredentials: {
      server: "xmclacr.azurecr.io",
      username: "acr-user",
      password: "acr-password-secret",
    },
    fetch: mockFetch,
  });

  const agentConfigJson = JSON.stringify({
    allocationId: "alloc-1",
    enrollmentToken: "super-secret-enrollment-token",
  });

  const receipt = await provider.createInstance({
    instanceName: "xmcl-d1-g1-test",
    regionCode: "cn-taiwan-2",
    vcpu: 2,
    memoryGiB: 4,
    mcPort: 25565,
    agentConfigJson,
    tags: { "xmcl-alloc": "alloc-1" },
  });

  assertEquals(capturedMethod, "PUT");
  assert(
    capturedUrl.endsWith(
      "/subscriptions/sub-123/resourceGroups/rg-xmcl/providers/Microsoft.ContainerInstance/containerGroups/xmcl-d1-g1-test?api-version=2023-05-01",
    ),
  );

  assertEquals(capturedBody?.location, "taiwannorth");
  assertEquals(capturedBody?.tags, {
    "xmcl-alloc": "alloc-1",
    "xmcl-managed": "dedicated-v1",
    "xmcl-region": "cn-taiwan-2",
  });

  const props = capturedBody?.properties as Record<string, unknown>;
  assertEquals(props.osType, "Linux");
  assertEquals(props.restartPolicy, "Never");
  assertEquals(props.ipAddress, {
    type: "Public",
    ports: [{ protocol: "TCP", port: 25565 }],
  });
  assertEquals(props.imageRegistryCredentials, [
    {
      server: "xmclacr.azurecr.io",
      username: "acr-user",
      password: "acr-password-secret",
    },
  ]);

  const containers = props.containers as Array<Record<string, unknown>>;
  assertEquals(containers.length, 1);
  assertEquals(containers[0].name, "mc-agent");

  const cProps = containers[0].properties as Record<string, unknown>;
  assertEquals(cProps.image, "xmclacr.azurecr.io/xmcl-dedicated-agent:v1");
  assertEquals(cProps.resources, { requests: { cpu: 2, memoryInGB: 4 } });
  assertEquals(cProps.ports, [{ protocol: "TCP", port: 25565 }]);

  const envVars = cProps.environmentVariables as Array<Record<string, unknown>>;
  assertEquals(envVars.length, 1);
  assertEquals(envVars[0].name, "XMCL_AGENT_CONFIG_JSON");
  assertEquals(envVars[0].secureValue, agentConfigJson);
  assertEquals("value" in envVars[0], false);

  assertEquals(receipt, {
    instanceId: "xmcl-d1-g1-test",
    ip: "20.187.10.5",
    status: "CREATING",
  });
});

Deno.test("AzureAciComputeProvider: createInstance omits imageRegistryCredentials for public images and requires agentConfigJson", async () => {
  let capturedBody: Record<string, unknown> | undefined;

  const provider = new AzureAciComputeProvider({
    subscriptionId: "sub-123",
    resourceGroup: "rg-xmcl",
    containerImage: "ghcr.io/voxelum/xmcl-dedicated-agent:latest",
    accessToken: "static-token",
    fetch: (_input, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return Promise.resolve(jsonResponse({ name: "xmcl-d1-pub" }, 201));
    },
  });

  await assertRejects(
    () =>
      provider.createInstance({
        instanceName: "xmcl-d1-pub",
        regionCode: "ger-frankfurt-1",
        vcpu: 2,
        memoryGiB: 4,
        mcPort: 25565,
      }),
    AzureAciError,
    "agentConfigJson",
  );

  await provider.createInstance({
    instanceName: "xmcl-d1-pub",
    regionCode: "ger-frankfurt-1",
    vcpu: 2,
    memoryGiB: 4,
    mcPort: 25565,
    agentConfigJson: "{}",
  });

  assertEquals(capturedBody?.location, "germanywestcentral");
  const props = capturedBody?.properties as Record<string, unknown>;
  assertEquals("imageRegistryCredentials" in props, false);
});

Deno.test("AzureAciComputeProvider: getInstance maps Running, Pending, and 404", async () => {
  const responses: Record<string, Response> = {
    "xmcl-running": jsonResponse({
      name: "xmcl-running",
      location: "southeastasia",
      tags: { "xmcl-region": "sgp-singapore-1" },
      properties: {
        provisioningState: "Succeeded",
        instanceView: { state: "Running" },
        ipAddress: {
          ip: "52.163.1.2",
          ports: [{ protocol: "TCP", port: 25565 }],
        },
      },
    }),
    "xmcl-pending": jsonResponse({
      name: "xmcl-pending",
      location: "westus2",
      tags: { "xmcl-region": "us-siliconvalley-2" },
      properties: {
        provisioningState: "Pending",
        instanceView: { state: "Waiting" },
      },
    }),
    "xmcl-missing": new Response(
      JSON.stringify({ error: { code: "ResourceNotFound", message: "Not found" } }),
      { status: 404 },
    ),
  };

  const provider = new AzureAciComputeProvider({
    subscriptionId: "sub-123",
    resourceGroup: "rg-xmcl",
    containerImage: "ghcr.io/voxelum/xmcl-dedicated-agent:latest",
    accessToken: "static-token",
    fetch: (input) => {
      const url = typeof input === "string" ? input : String(input);
      for (const [name, resp] of Object.entries(responses)) {
        if (url.includes(`/containerGroups/${name}`)) {
          return Promise.resolve(resp.clone());
        }
      }
      return Promise.resolve(new Response("unexpected", { status: 500 }));
    },
  });

  const running = await provider.getInstance("xmcl-running");
  assertEquals(running, {
    id: "xmcl-running",
    name: "xmcl-running",
    regionCode: "sgp-singapore-1",
    status: "RUNNING",
    pendingStatus: "Running",
    address: "52.163.1.2",
    port: 25565,
  });

  const pending = await provider.getInstance("xmcl-pending");
  assertEquals(pending, {
    id: "xmcl-pending",
    name: "xmcl-pending",
    regionCode: "us-siliconvalley-2",
    status: "CREATING",
    pendingStatus: "Waiting",
    address: undefined,
    port: undefined,
  });

  const missing = await provider.getInstance("xmcl-missing");
  assertEquals(missing, undefined);
});

Deno.test("AzureAciComputeProvider: listInstances handles nextLink pagination and region filtering", async () => {
  const page2Url =
    "https://management.azure.com/subscriptions/sub-123/resourceGroups/rg-xmcl/providers/Microsoft.ContainerInstance/containerGroups?api-version=2023-05-01&skiptoken=page2";

  const requestedUrls: string[] = [];
  const provider = new AzureAciComputeProvider({
    subscriptionId: "sub-123",
    resourceGroup: "rg-xmcl",
    containerImage: "ghcr.io/voxelum/xmcl-dedicated-agent:latest",
    accessToken: "static-token",
    fetch: (input) => {
      const url = typeof input === "string" ? input : String(input);
      requestedUrls.push(url);
      if (url.includes("skiptoken=page2")) {
        return Promise.resolve(
          jsonResponse({
            value: [
              {
                name: "xmcl-d1-tw-2",
                location: "taiwannorth",
                tags: { "xmcl-region": "cn-taiwan-2" },
                properties: {
                  provisioningState: "Succeeded",
                  instanceView: { state: "Running" },
                  ipAddress: { ip: "20.2.2.2", ports: [{ port: 25565 }] },
                },
              },
              {
                name: "xmcl-d1-br-1",
                location: "brazilsouth",
                tags: { "xmcl-region": "br-saopaulo-1" },
                properties: {
                  provisioningState: "Succeeded",
                  instanceView: { state: "Terminated" },
                },
              },
            ],
          }),
        );
      }
      return Promise.resolve(
        jsonResponse({
          value: [
            {
              name: "xmcl-d1-tw-1",
              location: "taiwannorth",
              tags: { "xmcl-region": "cn-taiwan-2" },
              properties: {
                provisioningState: "Creating",
              },
            },
            {
              name: "xmcl-d1-de-1",
              location: "germanywestcentral",
              tags: { "xmcl-region": "ger-frankfurt-1" },
              properties: {
                provisioningState: "Succeeded",
                instanceView: { state: "Running" },
              },
            },
          ],
          nextLink: page2Url,
        }),
      );
    },
  });

  const twOnly = await provider.listInstances("cn-taiwan-2");
  assertEquals(requestedUrls.length, 2);
  assertEquals(twOnly.map((i) => i.id), ["xmcl-d1-tw-1", "xmcl-d1-tw-2"]);
  assertEquals(twOnly[0].status, "CREATING");
  assertEquals(twOnly[1].status, "RUNNING");

  const all = await provider.listInstances("*");
  assertEquals(all.map((i) => i.id), [
    "xmcl-d1-tw-1",
    "xmcl-d1-de-1",
    "xmcl-d1-tw-2",
    "xmcl-d1-br-1",
  ]);
  assertEquals(all[3].status, "STOPPED");
});

Deno.test("AzureAciComputeProvider: deleteInstance succeeds on 200/202/204 and treats 404 as idempotent", async () => {
  const statusByName: Record<string, number> = {
    "cg-200": 200,
    "cg-202": 202,
    "cg-204": 204,
    "cg-404": 404,
    "cg-500": 500,
  };

  const provider = new AzureAciComputeProvider({
    subscriptionId: "sub-123",
    resourceGroup: "rg-xmcl",
    containerImage: "ghcr.io/voxelum/xmcl-dedicated-agent:latest",
    accessToken: "static-token",
    fetch: (input, init) => {
      assertEquals(init?.method, "DELETE");
      const url = typeof input === "string" ? input : String(input);
      for (const [name, status] of Object.entries(statusByName)) {
        if (url.includes(`/containerGroups/${name}`)) {
          return Promise.resolve(
            new Response(
              status === 500
                ? JSON.stringify({
                  error: { code: "InternalError", message: "boom" },
                })
                : null,
              { status },
            ),
          );
        }
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    },
  });

  assertEquals(await provider.deleteInstance("cg-200"), {});
  assertEquals(await provider.deleteInstance("cg-202"), {});
  assertEquals(await provider.deleteInstance("cg-204"), {});
  assertEquals(await provider.deleteInstance("cg-404"), {});

  await assertRejects(
    () => provider.deleteInstance("cg-500"),
    AzureAciError,
    "InternalError",
  );
});

Deno.test("AzureAci helpers: region mapping, name sanitization, status mapping", () => {
  assertEquals(resolveAzureAciLocation("cn-taiwan-2"), "taiwannorth");
  assertEquals(resolveAzureAciLocation("sgp-singapore-1"), "southeastasia");
  assertEquals(resolveAzureAciLocation("ger-frankfurt-1"), "germanywestcentral");
  assertEquals(resolveAzureAciLocation("us-siliconvalley-2"), "westus2");
  assertEquals(resolveAzureAciLocation("br-saopaulo-1"), "brazilsouth");
  assertEquals(resolveAzureAciLocation("japaneast"), "japaneast");
  assertEquals(
    resolveAzureAciLocation("cn-taiwan-2", { "cn-taiwan-2": "eastasia" }),
    "eastasia",
  );

  assertEquals(
    sanitizeAciContainerGroupName("XMCL_D1.Test--Name!"),
    "xmcl-d1-test--name",
  );
  assertEquals(mapAzureAciStatus("Succeeded", "Running"), "RUNNING");
  assertEquals(mapAzureAciStatus("Creating", undefined), "CREATING");
  assertEquals(mapAzureAciStatus("Deleting", "Running"), "DELETING");
  assertEquals(mapAzureAciStatus("Failed", undefined), "FAILED");
  assertEquals(mapAzureAciStatus("Succeeded", "Terminated"), "STOPPED");
});

Deno.test("LightNodeComputeProvider: adapter round-trip (create, get, list, delete)", async () => {
  const createdCalls: Array<Record<string, unknown>> = [];
  const releasedIds: string[] = [];

  const sampleInstance: LightNodeInstance = {
    id: "ecs-abc123",
    name: "xmcl-d1-g1-ln",
    regionCode: "cn-taiwan-2",
    zoneCode: "cn-taiwan-2-a",
    cpu: 2,
    memoryGiB: 4,
    systemDiskGiB: 50,
    dataDiskGiB: 0,
    status: "STARTED",
    pendingStatus: "",
    address: "103.1.2.3",
  };

  const mockClient: LightNodeComputeClient = {
    submitCreateInstance(input) {
      createdCalls.push(input as unknown as Record<string, unknown>);
      return Promise.resolve({
        asyncTaskUUID: "task-create-1",
        instanceId: "ecs-abc123",
      });
    },
    getInstance(id) {
      return Promise.resolve(id === "ecs-abc123" ? sampleInstance : undefined);
    },
    listInstances(regionCode, zoneCode) {
      assertEquals(regionCode, "cn-taiwan-2");
      assertEquals(zoneCode, "cn-taiwan-2-a");
      return Promise.resolve([sampleInstance]);
    },
    submitReleaseInstance(id) {
      releasedIds.push(id);
      return Promise.resolve({ asyncTaskUUID: "task-release-1" });
    },
  };

  const provider = new LightNodeComputeProvider({
    client: mockClient,
    regionProfiles: {
      "cn-taiwan-2": {
        imageResourceUUID: "img-ubuntu-2404",
        firewallUUID: "fw-mc-25565",
        sshKeyUUID: "key-xmcl-v1",
        packageCodes: {
          camp: "pkg-tw-camp-2c4g",
        },
        enabled: true,
      },
    },
  });

  assertEquals(provider.kind, "lightnode");
  assertEquals(provider.bootstrapMode, "ssh-tofu");

  const receipt = await provider.createInstance({
    instanceName: "xmcl-d1-g1-ln",
    regionCode: "cn-taiwan-2",
    vcpu: 2,
    memoryGiB: 4,
    mcPort: 25565,
    tier: "camp",
    packageCode: "fallback-pkg",
  });

  assertEquals(receipt, {
    instanceId: "ecs-abc123",
    createTaskUUID: "task-create-1",
    status: "CREATING",
  });
  assertEquals(createdCalls.length, 1);
  assertEquals(createdCalls[0], {
    packageCode: "pkg-tw-camp-2c4g",
    regionCode: "cn-taiwan-2",
    zoneCode: "cn-taiwan-2-a",
    instanceName: "xmcl-d1-g1-ln",
    imageResourceUUID: "img-ubuntu-2404",
    firewallUUID: "fw-mc-25565",
    sshKeyUUID: "key-xmcl-v1",
  });

  const fetched = await provider.getInstance("ecs-abc123");
  assertEquals(fetched, {
    id: "ecs-abc123",
    name: "xmcl-d1-g1-ln",
    regionCode: "cn-taiwan-2",
    status: "RUNNING",
    pendingStatus: undefined,
    address: "103.1.2.3",
  });
  assertEquals(await provider.getInstance("ecs-missing"), undefined);

  const listed = await provider.listInstances("cn-taiwan-2");
  assertEquals(listed.length, 1);
  assertEquals(listed[0].id, "ecs-abc123");

  const delReceipt = await provider.deleteInstance("ecs-abc123");
  assertEquals(delReceipt, { asyncTaskUUID: "task-release-1" });
  assertEquals(releasedIds, ["ecs-abc123"]);
});
