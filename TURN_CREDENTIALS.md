# TURN credential reuse (server-compatible repair)

## Deployment scope and key

RTC is served by `xmcl-web-signaling`. Deploy the backend before considering any
client changes; existing clients can still consume `servers` and `ttl`. This
repair does not require a launcher update, a database migration, or a new secret.
The existing `XMCL_TURN_CREDENTIAL_KEY` binding on signaling is now required by
production binding-name validation. Its expected value is 32 bytes encoded as
64 hexadecimal characters (base64 encoding of 32 bytes is also accepted).
Never log or copy its value to source or CI variables. API/AI do not need it.
The main-branch workflow deploys **all three Workers**; a signaling-only release
must be coordinated separately, not implied by this patch. No deployment was
performed during this repair.

Preserve the key across deployments/restarts. Replacing it makes existing
ciphertext undecryptable and fails closed; no key rotation/recovery API is
introduced here. Do not roll back to the old code while unresolved issuance
records exist: the old sweep can prune them and the old route releases unknown
provider outcomes.

## Lifecycle and compatibility

- A billing transaction rechecks active subscription and remaining allowance,
  reuses an existing ready issuance, or reserves exactly one pending issuance.
- Provider I/O and AES-GCM encryption happen outside billing transactions.
  Completion is conditional on the original issuance still being pending.
- Persisted credentials use a random 96-bit IV; authenticated data binds account,
  issuance identifier, original TURN session identifier and client expiry.
- Responses are `Cache-Control: no-store`; successful Cloudflare responses keep
  the existing `servers` shape and add integer remaining `ttl` and `expiresAt`.
  Reuse retains the original `turnSessionId`. TTL is rounded down and never
  refreshed to the original 86400 seconds.
- Client expiry is reservation time + requested lifetime, deliberately earlier
  than provider expiry when generation takes time. A distinct
  `exclusionExpiresAt` is completion time + lifetime; issuance gating, analytics
  query end, analytics eligibility and pruning all use that later upper bound.
  A request in the small gap between these bounds receives 503, not overlapping
  credentials. The existing analytics delay/two-hour finalization policy remains;
  this is not a general missed-sweep or accounting recovery redesign.
- Business denial (subscription/quota) retains HTTP 200 with no TURN servers.
  Pending, legacy, decrypt/config/provider failures return 503 with no credentials
  instead of a misleading successful empty refresh. A concurrent request can retry
  after the first completes; there is no process-local single-flight dependency.
  This relies only on ordinary HTTP error handling, not a new client response
  parser. Released-client error retention/retry behavior has **not** been executed
  end-to-end here; 503 must not be interpreted as a successful empty-server list.
- Both object and array `iceServers` provider shapes are accepted, but only with
  username, credential and filtered TURN/TURNS URLs. The existing provider
  endpoint is unchanged. Mock tests do not establish its live response contract.

## Existing records and safety

There is no automatic migration or cleanup. Legacy records without ready proof,
new pending reservations, response loss, rejection, malformed provider payloads,
and failed persistence remain indefinitely excluding new issuance for that
account, including after nominal expiry. Sweeps cannot prune these records.
There is no release method. Operator-confirmed provider expiry/revocation and a
separately reviewed recovery procedure are necessary to restore affected
accounts; this patch intentionally does not invent such a procedure.
Ready expired credentials can be replaced only after their provider exclusion
bound. Existing serialized state stores the new optional fields without a schema
migration. One account's ciphertext is never reused for another account.

## Verification

Local Node 24 verification (a minimal `Deno.test` shim, **not** the Deno runner):

```sh
node --experimental-transform-types --input-type=module -e 'const tests=[]; globalThis.Deno={test:(name,fn)=>tests.push({name,fn})}; for(const f of ["turnMetering.test.ts","turnCredentials.test.ts","routes/rtc.test.ts","routes/rtc.credentials.test.ts"]) await import("./src/"+f); for(const t of tests){await t.fn(); console.log("PASS",t.name)}'
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.workers.json
node --test scripts/production-worker-config.test.mjs
```

The Workers workflow additionally installs Deno and runs these four target files
using `deno test --allow-env --allow-read` (without network permission for tests).
Local checks cover first/repeated issuance, JSON-serialized state restart into a
new store/meter, expiry and provider-latency boundaries, concurrency, quota and
subscription rechecks, conditional completion, encrypted AAD/key tampering,
legacy/pending indefinite exclusion, errors and provider response shapes, and
analytics/pruning of the later provider expiry tail.

## Pre-release verification (2026-11-11)

Main's existing pnpm install omitted optional runtime binaries; its Wrangler
failed because `@cloudflare/workerd-darwin-arm64` was absent. The workflow now
uses `npm ci` (not `--omit=optional`), and the Deno step uses `--frozen`.
No application logic or lockfiles were changed in this verification pass.

A source-only archive (src/apps, required scripts and manifests, no env files or
node_modules) was tested on registered workspace `xmcl-ops` in an isolated OS
TEMP directory. Deno 2.9.3, npm 11.16.0 and lockfile Wrangler 4.115.0 were used;
this is Windows verification, not a claim that the Ubuntu CI job has run.
Commands from the extracted repository root:

```sh
npm ci --no-audit --no-fund
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.workers.json
node --test scripts/production-worker-config.test.mjs
deno test --frozen --allow-env --allow-read src/turnMetering.test.ts src/turnCredentials.test.ts src/routes/rtc.test.ts src/routes/rtc.credentials.test.ts
node node_modules/wrangler/bin/wrangler.js deploy --dry-run --config apps/signaling/wrangler.toml --outdir dryrun
```

Results: npm installed 87 packages; tsc passed; configuration tests 6/6;
Deno tests 16/16 (including Deno type checking, no test network permission);
signaling dry-run passed, upload 2608.24 KiB / gzip 389.34 KiB. npm 11 warned
that three esbuild/workerd install scripts were not allowlisted; platform
optional binaries were present and dry-run worked without approving scripts.
Wrangler emitted a non-fatal unenv `whatwg-url` default-export warning. Runtime
Mongo compatibility still needs live acceptance. Frozen Deno execution was
repeated successfully after the final npm ci.

SHA-256 before/after matched on Main and remote:

- package-lock.json: `808574df01f30e819c1ae2431b009f4bbc2e7dbde028f1121f56afbcbd2975d3`
- deno.lock: `e49774d8bc5bd38457c44f96b126978e87fa2f0b494c4e59898dc010d4dee7b2`

## Real-client acceptance entry and current blocker

The production entry is `POST https://signaling.xmcl.app/v1/rtc/official`,
requiring an XMCL session with `account:read`, an active Together subscription
and remaining allowance. Existing login routes are
`GET /v1/auth/:provider/authorize`, `POST /v1/auth/:provider/exchange` and the
launcher exchange route in `src/routes/session.ts`. DPoP-bound sessions require
fresh DPoP proofs for the exact method/URL, not a copied Bearer request.
The local-demo user is public mock-only and is not a production test account.

The parent confirmed no currently verified authorized test-account/test-key
entry. Historical references to independent test keys are not current authority.
**Real acceptance is blocked** pending an owner-selected existing eligible
account, a safe interactive login/session entry and an existing isolated TURN
key or explicit owner selection of the production key. Supply only account alias,
eligibility/remaining-quota metadata and secure references; never paste tokens,
credential ciphertext or TURN key values into chat. Do not create a subscription,
change a billing record, or generate credentials as a preflight workaround.

Public provider documentation currently demonstrates `/credentials/generate-ice-servers`
with array `iceServers`; this code intentionally keeps `/credentials/generate`.
Historical public examples describe that endpoint's object `iceServers`. Both
shapes are mock-tested, but neither establishes today's live endpoint contract.
Reference: https://developers.cloudflare.com/realtime/turn/generate-credentials/
Do not switch endpoints without a separate reviewed source change and tests.

Main has cached Playwright Chromium revision 1194 (not yet executed here).
For the authorized acceptance, use a local browser harness, not a public TURN
checker that receives credentials. Two `RTCPeerConnection`s should use
`iceTransportPolicy: "relay"`; connect a DataChannel, negotiate SDP/ICE locally,
and verify the selected candidate pair is relay via `getStats()`. Enforce a
120-second watchdog from before connection creation and an aggregate application
payload budget of 2 MiB across both senders; close channels and both PCs on
success, error, budget exhaustion or timeout. This bounds application data, not
ICE/DTLS/TURN protocol overhead or exact billed egress. Never log SDP, ICE
candidate addresses, usernames, credentials or response bodies.

Acceptance sequence (owner execution only): first successful issuance, immediate
refresh, a fresh backend process/isolate using the same persisted store/key,
then refresh again. Compare credentials in memory only, verify unchanged
turnSessionId/expiresAt, decreasing integer ttl, no-store and one provider
issuance. Exercise the released launcher refresh/error path as well; browser
relay success alone is not launcher acceptance. Do not inject a production
unknown-outcome failure: it intentionally excludes the account indefinitely.
Record only status/timing, relay type, byte counts and equality booleans. A
503/response loss is a stop condition, not permission to clear pending records.

## Signaling-only release and rollback constraints

Only after controlled acceptance passes and the parent authorizes release, run
from the verified checkout with its existing authenticated Wrangler environment:

```sh
npm ci --no-audit --no-fund
node node_modules/wrangler/bin/wrangler.js secret list --config apps/signaling/wrangler.toml | node scripts/production-worker-config.mjs --validate-bindings --surface=signaling
node node_modules/wrangler/bin/wrangler.js deployments list --config apps/signaling/wrangler.toml
node node_modules/wrangler/bin/wrangler.js deploy --dry-run --config apps/signaling/wrangler.toml
node node_modules/wrangler/bin/wrangler.js deploy --config apps/signaling/wrangler.toml
```

The binding-list check validates names only, not key bytes or provider validity.
Preserve the deployed encryption key and all production secrets; do not bulk
replace them merely to release code. Record current version/deployment IDs and
binding-name metadata before publishing. The repository main workflow still
deploys API, AI and signaling: do not trigger it for a signaling-only release.
Do not run `deploy:workers`, API/AI deploys, DB migration or production cleanup.

Rollback must target a reviewed version that preserves pending/legacy exclusion,
ready credential encryption and the later provider expiry bound, with the same
key. Do not blindly run Wrangler rollback to the pre-fix version: its old
sweep/unknown-outcome logic is unsafe for newly written records. If no compatible
version exists, stop new issuance via a separately approved containment plan and
forward-fix; do not erase records, rotate the key, or delete/migrate Durable
Objects to make rollback possible. Inspect migration compatibility before any
rollback. No live credentials, production DB writes or deployments were performed
in this verification pass.
