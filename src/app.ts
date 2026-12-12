import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";

import appinstaller from "./routes/appinstaller.ts";
import appx from "./routes/appx.ts";
import backupStoragePolicy from "./routes/backupStoragePolicy.ts";
import databaseDownloads from "./routes/databaseDownloads.ts";
import elyby from "./routes/elyby.ts";
import flights from "./routes/flights.ts";
import multiplayer from "./routes/multiplayer.ts";
import kookBadge from "./routes/kookBadge.ts";
import latest from "./routes/latest.ts";
import modrinth from "./routes/modrinth.ts";
import notifications from "./routes/notifications.ts";
import news from "./routes/news.ts";
import prebuilds from "./routes/prebuilds.ts";
import releases from "./routes/releases.ts";
import rtc from "./routes/rtc.ts";
import translation from "./routes/translation.ts";
import zulu from "./routes/zulu.ts";
import account from "./routes/account.ts";
import session from "./routes/session.ts";
import billing from "./routes/billing.ts";
import waffo from "./routes/waffo.ts";
import sharedProfiles from "./routes/sharedProfiles.ts";
import chatCompletions from "./routes/chatCompletions.ts";
import xmclPlus from "./routes/xmclPlus.ts";
import dedicatedRentalV1 from "./routes/dedicatedRentalV1.ts";
import type { AppEnv } from "./types.ts";
import { AccountError } from "./account.ts";
import { handleAccountError, requestId } from "./accountHttp.ts";

/**
 * Builds the shared Hono application. This is the single source of truth for all
 * HTTP routes and is reused by every platform entry point (Deno, Cloudflare
 * Workers, Azure Functions). Platform-specific behaviour (DB connector,
 * realtime upgrade, geo) is injected via context variables set in per-platform
 * middleware.
 */
export interface CreateAppOptions {
  /**
   * Limits the mounted route family for an isolated public domain. The
   * default keeps the historical all-routes composition used by tests and
   * non-Cloudflare runtimes.
   */
  routeSurface?: "all" | "api" | "ai" | "signaling";
  /** Public payment routes. Defaults to true when omitted. */
  billingRoutes?: boolean;
  /** Mounts XMCL Together Home subscription and allowance routes. Defaults to true. */
  xmclPlusRoutes?: boolean;
  /** Mounts Dedicated Rental v1 routes (feature-flagged per environment). Defaults to true. */
  dedicatedRentalV1Routes?: boolean;
  /** Mounts the configured Waffo checkout and signed webhook routes. */
  paymentRoutes?: boolean;
  /**
   * Most deployments retain the historical permissive CORS middleware. Isolated
   * control planes can opt out and attach CORS only to their reviewed routes.
   */
  corsOptions?: Parameters<typeof cors>[0] | false;
  /** Isolated control planes mount account/session routes only after their guard. */
  accountSessionRoutes?: boolean;
  /** Allows disabling the real provider-backed chat proxy in tests. */
  chatCompletionsRoutes?: boolean;
}

export function createApp(
  register?: (app: Hono<AppEnv>) => void,
  options: CreateAppOptions = {},
) {
  const app = new Hono<AppEnv>();
  const surface = options.routeSurface ?? "all";
  const allRoutes = surface === "all";
  const apiRoutes = allRoutes || surface === "api";
  const aiRoutes = allRoutes || surface === "ai";
  const signalingRoutes = allRoutes || surface === "signaling";

  if (options.corsOptions !== false) {
    app.use("*", cors(options.corsOptions));
  }

  // Platform entry points inject their middleware here (geo, DB, realtime
  // upgrade) before the shared routes run.
  register?.(app);

  if (apiRoutes) {
    app.route("/", latest);
    app.route("/", releases);
    app.route("/", notifications);
    app.route("/", news);
    app.route("/", flights);
    app.route("/", translation);
    app.route("/", zulu);
    app.route("/", elyby);
    app.route("/", modrinth);
    app.route("/", kookBadge);
    app.route("/", appx);
    app.route("/", appinstaller);
    app.route("/", databaseDownloads);
    app.route("/", prebuilds);
    app.route("/", backupStoragePolicy);
    app.route("/", sharedProfiles);
  }
  if (signalingRoutes) {
    app.route("/", multiplayer);
    app.route("/", rtc);
  }
  if (options.accountSessionRoutes !== false && apiRoutes) {
    app.route("/", session);
    app.route("/", account);
  }
  if (options.chatCompletionsRoutes !== false && aiRoutes) {
    app.route("/", chatCompletions);
  }
  if (apiRoutes) {
    if (options.billingRoutes !== false) {
      app.route("/", billing);
    }
    if (options.xmclPlusRoutes !== false) {
      app.route("/", xmclPlus);
    }
    if (options.dedicatedRentalV1Routes !== false) {
      app.route("/", dedicatedRentalV1);
    }
    if (options.paymentRoutes !== false) {
      app.route("/", waffo);
    }
  }

  // Index: list the registered routes (mirrors the original `/`).
  app.get("/", (c) => {
    const seen = new Set<string>();
    const paths = app.routes
      .map((r) => r.path)
      .filter((p) => {
        if (p === "/" || seen.has(p)) return false;
        seen.add(p);
        return true;
      });
    return c.json(paths);
  });

  app.onError((err, c) => {
    if (err instanceof AccountError) {
      return handleAccountError(err, c);
    }
    if (err instanceof HTTPException) {
      return err.getResponse();
    }
    const id = requestId(c);
    console.error({
      event: "app.exception",
      requestId: id,
      method: c.req.method,
      path: new URL(c.req.url).pathname,
      errorName: err.name,
    });
    return c.json(
      {
        error: "internal_error",
        message: "Internal Server Error",
        requestId: id,
      },
      500,
    );
  });

  return app;
}

export type App = ReturnType<typeof createApp>;
