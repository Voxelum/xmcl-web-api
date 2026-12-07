// deno-lint-ignore-file no-explicit-any
import { observeWorkerRequest } from "../../src/cloudflare/observability.ts";
import { createCloudflareApp } from "../../src/cloudflare/runtime.ts";
import type { ExecutionContext } from "../../src/cloudflare/types.ts";
import {
  enforceConfiguredRuntimeEnvironment,
} from "../../src/runtimeEnvironment.ts";

export default {
  fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    return observeWorkerRequest(
      request,
      async () => {
        const envError = enforceConfiguredRuntimeEnvironment(env);
        if (envError) {
          return Response.json(
            {
              error: envError,
              message: "Worker environment configuration is invalid",
            },
            { status: 503, headers: { "Cache-Control": "no-store" } },
          );
        }
        return await createCloudflareApp(env, "ai").fetch(request, env, ctx);
      },
    );
  },
};
