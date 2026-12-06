# Seed XMCL translations in Cloudflare D1

Use Node.js 22.13 or later. No MongoDB connection is needed. From the repository
root, put the `coturn__*.ndjson[.gz]` and `xmcl-api__*.ndjson[.gz]` backups in
one directory. Keep only one form (plain or gzip) per collection. Generate SQL
into a new or empty directory. `--sqlite` is optional; it applies the migration
and all chunks to a new local database, then checks its integrity and row count.
Only import chunks from a successful run.

```sh
node scripts/export_translations_for_d1.mjs /path/to/mongo-backups /path/to/translation-sql \
  --sqlite /path/to/translations.sqlite --as-of 2026-07-29T00:00:00.000Z
sqlite3 /path/to/translations.sqlite 'SELECT locale, status, COUNT(*) FROM translations GROUP BY locale, status;'
```

Set `--as-of` to the intended cutover time to reproduce the same refresh
schedules; the default is the current time. Locale-specific collections win
(`coturn` before `xmcl-api`), then `translated` supplies missing content. For
duplicate content in the same collection, the first valid document wins. The
script sums the per-locale legacy `langs` counter and the newer `requestCount`,
taking the maximum within each schema to avoid double-counting duplicate
snapshots. It merges the observed time range and uses the latest modern request
for refresh/backoff. Completed cache entries without queued work get a staggered
refresh over the next day. Pending entries and missing or mismatched source
versions are eligible at cutover (or their `notBefore`, if later).

Create the remote database first. Replace the placeholder in the commented
`TRANSLATION_DB` block in `apps/api/wrangler.toml` with the real ID returned by
`create` and uncomment it **locally** so Wrangler can apply migrations; do not
deploy the Worker with the binding until the import is verified. The migration
directory is shared with `SHARED_PROFILES_DB`, so applying it to
`xmcl-translations` may also create the unused `shared_profiles` table there.

```sh
npx wrangler d1 create xmcl-translations --config apps/api/wrangler.toml
# If Wrangler prompts to add a binding automatically, decline and configure it manually with the real ID.
npx wrangler d1 migrations apply xmcl-translations --remote --config apps/api/wrangler.toml
(
  set -e
  for chunk in /path/to/translation-sql/translations-chunk-*.sql; do
    npx wrangler d1 execute xmcl-translations --remote --yes --config apps/api/wrangler.toml --file="$chunk"
  done
)
npx wrangler d1 execute xmcl-translations --remote --config apps/api/wrangler.toml \
  --command='SELECT locale, status, COUNT(*) FROM translations GROUP BY locale, status;'
npx wrangler d1 export xmcl-translations --remote --config apps/api/wrangler.toml \
  --table=translations --output=/path/to/d1-translations-export.sql
```

Run the import serially. SQL files have no explicit transactions; large
descriptions are assembled in a staging table and published atomically as full
rows, without truncation. If a chunk fails, rerun that chunk (or all chunks from
the same export). Replays neither add imported counters again nor replace
existing translated content or live leases. A row larger than D1's limit aborts
the export with its key rather than silently dropping it. Check the final row
counts against the local database; check D1 storage quotas (500 MB Free, 10 GB
Paid) before creating the target.

After verification, deploy the API Worker with the binding enabled. A D1 cache
hit now reports `x-xmcl-translation-source: cloudflare-d1` unless the request
was served by KV. Keep `AZURE_TRANSLATION_TABLE_URL` for rollback: remove the D1
binding to restore Azure Table storage. The API does not read through to Azure
if D1 is bound and a row is absent.
