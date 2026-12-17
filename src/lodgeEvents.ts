import { createHash, randomUUID } from "node:crypto";
const kinds = [
  "wallet_top_up",
  "plus_pass",
  "plus_subscription",
  "dedicated_starter_pack",
  "dedicated_service_funding",
];
export const reasons = [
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
    const id = key(event, revision ?? run ?? order ?? service ?? randomUUID());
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
