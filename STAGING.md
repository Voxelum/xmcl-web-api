# Staging Environment & Promotion Runbook

This repository deploys three symmetric Cloudflare Workers to a dedicated
3-subdomain **staging** environment before promoting to **production**:

| Surface   | Staging Worker (`--env staging`) | Staging Domain                | Production Worker    | Production Domain    |
| --------- | -------------------------------- | ----------------------------- | -------------------- | -------------------- |
| API       | `xmcl-web-api-staging`           | `api-staging.xmcl.app`        | `xmcl-web-api`       | `api.xmcl.app`       |
| AI        | `xmcl-web-ai-staging`            | `ai-staging.xmcl.app`         | `xmcl-web-ai`        | `ai.xmcl.app`        |
| Signaling | `xmcl-web-signaling-staging`     | `signaling-staging.xmcl.app`  | `xmcl-web-signaling` | `signaling.xmcl.app` |

## Trunk Promotion Flow

Pushes to `main` run `.github/workflows/main_xmcl-core-api.yml`:

1. **`verify`**: runs `npm run typecheck:workers` (both production & staging
   dry-runs), Worker config & isolation tests, and the full Deno test suite
   (`deno test --frozen --allow-env --allow-read src apps`).
2. **`deploy_staging`** (`environment: staging`): synchronizes staging variables,
   verifies required staging secrets, deploys `api` → `ai` → `signaling`, and
   runs `node scripts/smoke-workers.mjs --env=staging`.
3. **`deploy_production`** (`environment: production`): waits for required
   reviewers to approve the `production` GitHub Environment gate, then deploys
   and smoke-tests production.

For staging-only runs, trigger `workflow_dispatch` with
`skip_production: true`.

## One-Time Setup Checklist

### 1. Cloudflare Domain & Worker Bootstrap

1. **Free `api-staging.xmcl.app` if previously bound to an older Worker**:
   In the Cloudflare dashboard (**Workers & Pages** → legacy
   `xmcl-web-api-shared-sgp-staging` → **Settings → Domains & Routes**), remove
   the `api-staging.xmcl.app` custom domain before the first staging deploy.
2. **First-time deploy bootstrap** (so `wrangler secret put` targets exist):
   Because `wrangler secret list` / `secret bulk` require each Worker script to
   exist at least once, run the initial bootstrap deploy once from an
   authenticated machine (API first so `DpopReplayObject` exists for cross-script
   bindings):
   ```bash
   npm run deploy:workers:staging
   ```
3. **Staging D1 databases (shared with production to reduce complexity)**:
   - **`SHARED_PROFILES_DB`**: Staging shares `xmcl-shared-profiles`
     (`ef6d2ec3-d1aa-4ed6-a346-ab0b4a7d6012`) with production.
   - **`TRANSLATION_DB`**: Currently bound to `xmcl-translations-staging`
     (`c9255318-dbed-451e-9da2-95e03f430eb1`) because production has not yet
     created/cut over `xmcl-translations` D1. Once production creates and binds
     its `TRANSLATION_DB` (`xmcl-translations`), point `[env.staging]` to that
     same `database_id` (and optionally delete `xmcl-translations-staging`) so
     both environments share one D1 database.
   - Stateful/commercial data remains strictly isolated: MongoDB
     (`coturn_staging` vs `coturn`), Durable Objects, Waffo (`test` vs `prod`),
     and OAuth redirect policies.

### 2. GitHub Environments

1. Create GitHub Environment **`staging`** (no manual approval required so
   pushes to `main` deploy automatically):
   - Secrets:
     - `CLOUDFLARE_API_TOKEN`
     - `MONGODB_NAME` = `coturn_staging` (must contain `staging` and never be `coturn`)
   - Variables:
     - `BILLING_CURRENCY` = `USD`
     - `BILLING_RATES_JSON` = JSON array (e.g. `[]` or staging rate table)
     - `WAFFO_ENVIRONMENT` = `test` (strictly required)
     - `WAFFO_STORE_ID` = Waffo test store ID
     - `WAFFO_PRODUCT_ID` = optional Waffo test product ID
2. Configure GitHub Environment **`production`**:
   - Add **Required reviewers** (e.g. repository owner) so `deploy_production`
     pauses after staging smoke tests pass until explicitly approved.

### 3. Per-Worker Staging Secrets (Never Reuse Production Keys)

Set via `npx wrangler secret put <NAME> --config apps/<app>/wrangler.toml --env staging`:

- **All three (`api`, `ai`, `signaling`)**:
  - `MONGO_CONNECION_STRING` (prefer a dedicated Mongo/Cosmos user scoped to `coturn_staging`)
  - `XMCL_SESSION_SECRET_PRIMARY` (fresh random secret; identical across all 3 staging Workers)
- **`api` and `signaling`**:
  - `XMCL_MULTIPLAYER_TICKET_SECRET` (fresh random secret >= 32 chars; identical across staging `api` and `signaling`)
- **`api` only**:
  - `WAFFO_MERCHANT_ID`, `WAFFO_PRIVATE_KEY` (Waffo `test` sandbox credentials; point Waffo test webhook to `https://api-staging.xmcl.app/v1/webhooks/waffo`)
  - Optional: `GITHUB_PAT`, `CURSEFORGE_KEY`, `XMCL_MICROSOFT_CLIENT_ID`,
    `XMCL_GOOGLE_CLIENT_ID` / `XMCL_GOOGLE_CLIENT_SECRET`,
    `XMCL_DISCORD_CLIENT_ID` / `XMCL_DISCORD_CLIENT_SECRET`,
    `XMCL_MODRINTH_CLIENT_ID` / `XMCL_MODRINTH_CLIENT_SECRET`
    (register `https://staging.xmcl.app/oauth/callback` and
    `https://xmcl-page-staging.pages.dev/oauth/callback` with each OAuth app)
- **`ai` only**:
  - `AGNES_API_KEYS` (JSON array string), optional `DEEPSEEK_API_KEYS`
- **`signaling` only**:
  - `CLOUDFLARE_APP_ID`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ANALYTICS_API_TOKEN`
  - Optional: `RTC_SECRET`, `TURNS`

## Safety Guardrails

- **Runtime fail-closed**: `src/runtimeEnvironment.ts` rejects any request or
  cron invocation with `503` if `XMCL_DEPLOYMENT_ENVIRONMENT = "staging"` is
  paired with a non-staging `MONGODB_NAME` or `WAFFO_ENVIRONMENT !== "test"`
  (and conversely prevents production from using staging DB, test Waffo, or
  staging OAuth redirects).
- **OAuth isolation**: Staging disables built-in `xmcl.app` / `www.xmcl.app`
  web callbacks automatically (`includeProductionDefaults: false`).
- **Wrangler isolation check**: `node scripts/production-worker-config.mjs --validate-wrangler-isolation`
  runs in CI to prevent `[env.staging]` from referencing production domains,
  production cross-script DOs (`xmcl-web-api`), production rate-limit namespace
  `47001`, or the production `xmcl-translation` queue. (Low-risk content D1
  bindings `SHARED_PROFILES_DB` and `TRANSLATION_DB` are intentionally allowed
  to be shared.)
