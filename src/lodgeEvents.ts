import { createHash, randomUUID } from "node:crypto";
const kinds = [
  "wallet_top_up",
  "plus_pass",
  "plus_subscription",
  "dedicated_starter_pack",
  "dedicated_service_funding",
];
export const reasons = [
  "invalid_offer_version",
  "invalid_offer_id",
  "dedicated_invalid_purchase",
  "dedicated_offer_not_found",
  "dedicated_region_unavailable",
  "dedicated_invalid_service_name",
  "invalid_subdomain",
  "subdomain_reserved",
  "subdomain_taken",
  "invalid_starter_pack_top_up",
  "idempotency_conflict",
  "invalid_bundle_metadata",
  "bundle_quota_exceeded",
  "azure_blob_region_key_not_configured",
  "azure_blob_region_invalid",
  "azure_blob_not_configured",
  "signature",
  "envelope",
  "payment_status",
  "order_or_amount",
  "invalid_world_upload_metadata",
  "invalid_snapshot_metadata",
  "dedicated_service_not_found",
  "dedicated_service_not_active",
  "dedicated_world_upload_requires_stopped",
  "world_upload_exceeds_quota",
  "world_upload_rate_limited",
  "storage_quota_exceeded",
  "unauthorized",
  "signing",
];
export const events = [
  "starter_rejected",
  "bundle_prepare_failed",
  "bundle_committed",
  "checkout",
  "checkout_rejected",
  "checkout_error",
  "paid",
  "credited",
  "webhook_rejected",
  "entitled",
  "entitlement_failed",
  "service_created",
  "ready",
  "players_positive",
  "world_prepare_failed",
  "snapshot_prepare_failed",
  "world_committed",
  "snapshot_committed",
  "snapshot_recovery_saved",
  "snapshot_save_failed",
] as const;
function key(domain: string, id: string) {
  return createHash("sha256").update(`lodge:v1:${domain}:${id}`).digest("hex")
    .slice(0, 32);
}
export function lodge(
  event: typeof events[number],
  input: {
    order?: string;
    service?: string;
    run?: string;
    revision?: string;
    kind?: string;
    reason?: string;
  } = {},
) {
  try {
    if (!events.includes(event)) return;
    const { order, service, run, revision, kind, reason } = input;
    const id = key(
      event,
      event.endsWith("_prepare_failed")
        ? randomUUID()
        : revision ?? run ?? order ?? service ?? randomUUID(),
    );
    console.info(JSON.stringify({
      schema: "lodge.v1",
      event,
      id,
      ...(order && { order: key("order", order) }),
      ...(service && { service: key("service", service) }),
      ...(run && { run: key("run", run) }),
      ...(kind && { kind: kinds.includes(kind) ? kind : "other" }),
      ...(reason !== undefined &&
        { reason: reasons.includes(reason) ? reason : "other" }),
    }));
  } catch { /* Observability must never fail a transaction. */ }
}
