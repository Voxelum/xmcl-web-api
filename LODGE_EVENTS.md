# Lodge server evidence (v1)

Select one deployment/environment and time range in the log collector. Export only `console.info` message bodies containing `"schema":"lodge.v1"` as JSONL (unwrap collector metadata first). Run `deno run scripts/lodge-summary.ts < events.jsonl`. Input fits in memory; unrelated lines are skipped. Output is aggregate only. In SQL over parsed rows:

```sql
SELECT event,kind,reason,count(DISTINCT id) AS n
FROM logs WHERE schema='lodge.v1' GROUP BY event,kind,reason;
```

Deduplicate by id before joins. Keys are domain-separated SHA256 prefixes (128 bits) for random business identifiers, not identities. Never use customer supplied names, tokens or addresses as keys. Restrict access and retention like other operational logs. No new database or delivery guarantee: sampling, loss, window boundaries and deployment changes can break joins. Not historical backfill or financial reconciliation.

* Checkout is a returned Waffo SDK session, not a browser visit. Rejection means session HTTP 4xx or provider error envelope; other exceptions are checkout_error. Webhook rejection reasons cover signature, envelope, completion status and order/amount mismatch, not every HTTP validation failure. Rejections without trusted IDs and prepare failures count attempts with fresh IDs.
* paid = verified OrderCompleted succeeded matching local Waffo order, currency, subtotal and sufficient total. credited = newly committed wallet/pool credit. Match by order; paidAndCredited is their intersection. Neither web status nor activation implies paid. No refund netting or recurring renewal payment count. entitled tracks direct pass, subscription activation and starter fulfillment. Starter entitlement and pool credit carry service; generic wallet spend cannot be attributed to a particular order.
* Join service_created to ready by service, then players_positive by run (allocation). Only validated agent-reported positive count transitions, deduplicated per allocation; no independent player authentication, distinct users or play duration. readyWithPlayers counts intersection, not temporal ordering. paidStarterWithPlayers also requires starter entitlement, payment and credit, and positive presence on that service, not necessarily in a ready run.
* world = owner upload, snapshot = agent save. Prepare failures cover orchestrator calls including signing, not client-side uploads or pre-route failures. Committed counts distinct promoted canonical revisions, not issued URLs. No inference that absence of a commit means data loss.

## Local refusals and lean bundles

`starter_rejected` counts local 4xx attempts inside the starter-pack handler. `invalid_offer_version` means malformed/nonpositive version; `dedicated_offer_not_found` means no matching offer/version/currency (the validator does not distinguish these). Other allowlisted validation codes include top-up, service name, region and subdomain checks. Unknown reasons become `other`. SDK provider failures surface as 503 and are not counted again here. No order exists for most local refusals.

`bundle_prepare_failed`, `world_prepare_failed` and `snapshot_prepare_failed` retain the service hash once ownership or agent allocation has been resolved. Earlier failures have no trusted service link. Regional blob errors such as `azure_blob_region_key_not_configured:<region>` drop the suffix. Each failed attempt has an independent event ID even on the same service. `bundle_committed` counts distinct verified bundles only after persisted modpack configuration returns the matching blob binding; it does not prove the agent later downloaded it. Join on service for service-level recovery, not attempt-level attribution.
