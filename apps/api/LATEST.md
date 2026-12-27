# Latest snapshot rollout (staging warm; production off)

Staging now declares its own `LATEST_KV`, `LATEST_SYNC` and migration in Wrangler. Do not duplicate the staging example below. Enable only through the matching GitHub Environment: `LATEST_GITHUB_TOKEN` is required for refresh, `LATEST_WEBHOOK_SECRET` for signed events. The API sync step forwards nonblank values only. Empty values do **not** remove existing Worker secrets. Never substitute a deployment token or generic PAT. `latest.missing_token` means the writer is idle, not that a refresh succeeded.

The KV entry `latest:v2:<environment>` is a small verification pointer; `<key>:<digest>` is the immutable SHA-256 checked public payload. Publish content first, pointer last. A missing/corrupt referenced payload fails closed, never reverting to a withdrawn release. The pointer expires after 24h; content retention is seven days with a five-day refresh threshold, not a serving TTL. DO chunk hashes avoid rewriting unchanged validator data. A verified unchanged cycle still writes one pointer. Cache API misses normally read two KV keys. Only the two possible SemVer channel winners need full assets; each validator page retains its own winners in case of a withdrawal elsewhere. Check `publicBytes`, `stateBytes`, `chunkWrites` and `publishBlob` on `latest.published`.

Both API environments already schedule `*/5 * * * *`. Production has no Latest namespace or coordinator until separately enabled. Do not reuse Translation, D1, replay or alert storage. Leave `LATEST_MODE` unset for the existing on-demand GitHub path; the new scheduler is inert. The webhook is `/hooks/github/latest` on the API Worker only. No changes to News.

## Configuration after separate approval

Supply two **different** dedicated KV namespaces and environment-specific SQLite Durable Object migrations. Merge the following snippets into `apps/api/wrangler.toml` only after verifying each deployed migration history. Keep all prior tags/classes, append the next migration in each environment, and use real IDs only in the deployment configuration. No extra cron. Set `LATEST_MODE = "warm"` inside the existing `[vars]` or `[env.staging.vars]`, one environment at a time. Do not replace those tables.

```toml
[[env.staging.kv_namespaces]]
binding = "LATEST_KV"
id = "<staging-only-kv-id>"
[[env.staging.durable_objects.bindings]]
name = "LATEST_SYNC"
class_name = "LatestSyncObject"
[[env.staging.migrations]]
tag = "v2-latest-sync-staging"
new_sqlite_classes = ["LatestSyncObject"]

[[kv_namespaces]]
binding = "LATEST_KV"
id = "<production-only-kv-id>"
[[durable_objects.bindings]]
name = "LATEST_SYNC"
class_name = "LatestSyncObject"
[[migrations]]
tag = "v2-latest-sync-production"
new_sqlite_classes = ["LatestSyncObject"]
```

Use a distinct environment secret `LATEST_WEBHOOK_SECRET` and a dedicated `LATEST_GITHUB_TOKEN` (read-only public repository access only, no private access; recommended since anonymous GitHub limits can be exhausted). Do not use the deployment token. In **voxelum/x-minecraft-launcher**, after separate approval, configure HTTPS JSON webhooks on `https://api-staging.xmcl.app/hooks/github/latest` and `https://api.xmcl.app/hooks/github/latest`, TLS verification enabled, release events only, matching per-environment secrets. Ping is acknowledged, not a refresh. No secret means 503. HMAC-SHA256 covers exact body bytes (1 MiB cap). Only a verified body digest is enqueued, not a download URL or release data. The latest 512 admitted digests are remembered for up to 24 hours; identical events within that window coalesce. Cron reconciles missed events. A 202 means queued, not published.

## Acceptance and rollback

1. Stage `warm` first. The read path remains legacy; the coordinator alarm runs after the next scheduled tick or signed release. Inspect `latest.published` (requests, notModified, complete, count, elapsedMs) and check `latest:v2:staging` via authorized read-only tooling. Require a recent verifiedAt, correct stable and preview versions, expected installers, and a second successful sync. Compare against the trusted release list; if truncated, never infer a global maximum outside the scanned window. Do not switch on a failed, empty or unexpected seed.
2. Switch staging to `serve`. Smoke `/latest`, `?version=...`, `?prerelease=1`, translated notes and `/appinstaller`. Verify `latest.read` sources (`edge`, `kv`, `unavailable`), ageSeconds, edge/read ratio, `latest.refresh_failed`, `latest.enqueue_failed` and 503 rate. `requests` counts successful-cycle GitHub calls including optional notes, not end-user downloads. No GitHub reads on these serving paths, even when cold. `/appx` and `/releases/:filename` are browser redirects, not server-side binary proxies. Verify no effect on the other scheduled tasks. Repeat warm/serve independently for production (`latest:v2:production`).
3. Roll back to `warm` for legacy reads with continued synchronization, or unset mode to stop both synchronization and snapshot reads. Do not delete DO migrations or bindings during rollback. No caller-controlled cache bust or manual production refresh endpoint exists.

## Boundaries

One coordinator per deployment serializes publication, coalesces bursts and honors throttling. Only the DO updates KV; page validators stay private. A complete successful refresh replaces the previous public data, including empty lists after withdrawal. Errors leave the last known good value untouched. No failed fetch or cache hit renews its age. Only successful trusted origin validation (including conditional 304) creates a new verification epoch. 8 MiB public budget, up to 30 pages of 30 (including a terminal probe), 45 outbound requests per cycle; optional notes fall back to release text. An incomplete scan cannot overwrite the last good value. Incomplete snapshots always return 503, as does no-match with data older than five minutes. Cache API is optional (30-second buckets); KV propagation and negative caching are eventually consistent. A warm isolate rejects earlier generations after observing a newer one; different colos can still see old data temporarily. Withdrawal is not globally instantaneous. A failed origin may leave the last verified snapshot readable for at most 24 hours; thereafter requests fail closed. If urgent revocation cannot tolerate this delay, disable snapshot reads and independently verify the upstream and any other caches. The snapshot is public metadata only, not an authenticity guarantee for downloaded binaries.
