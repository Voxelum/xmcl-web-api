#!/usr/bin/env -S deno run --allow-env --allow-net
/**
 * One-time helper to inspect or create the Waffo Pancake monthly subscription
 * product for XMCL Together Home ($2.99/mo).
 *
 * Dry-run by default! Pass `--apply` to create the product if none exists.
 *
 * Required env vars:
 *   WAFFO_MERCHANT_ID
 *   WAFFO_PRIVATE_KEY
 *   WAFFO_STORE_ID
 * Optional:
 *   WAFFO_API_BASE_URL (default: https://api.waffo.ai)
 */
import { BillingCycle, TaxCategory, WaffoPancake } from "@waffo/pancake-ts";

const apply = Deno.args.includes("--apply");
const merchantId = Deno.env.get("WAFFO_MERCHANT_ID");
const privateKey = Deno.env.get("WAFFO_PRIVATE_KEY");
const storeId = Deno.env.get("WAFFO_STORE_ID");
const apiBaseUrl = Deno.env.get("WAFFO_API_BASE_URL");

if (!merchantId || !privateKey || !storeId) {
  console.error(
    "Missing WAFFO_MERCHANT_ID, WAFFO_PRIVATE_KEY, or WAFFO_STORE_ID.",
  );
  Deno.exit(1);
}

const client = new WaffoPancake({
  merchantId,
  privateKey,
  ...(apiBaseUrl ? { baseUrl: apiBaseUrl } : {}),
});

const existing = await client.graphql.query<{
  subscriptionProducts?: Array<{
    id?: string;
    name?: string;
    status?: string;
    metadata?: unknown;
  }>;
}>({
  query: `query XmclPlusSubscriptionProducts($storeId: String!) {
    subscriptionProducts(
      storeId: $storeId
      filter: { status: { eq: "active" } }
    ) {
      id
      name
      status
      metadata
    }
  }`,
  variables: { storeId },
});

const matches = (existing.data?.subscriptionProducts ?? []).filter((p) => {
  const meta = typeof p.metadata === "string"
    ? JSON.parse(p.metadata)
    : p.metadata;
  return meta && typeof meta === "object" &&
    (meta as Record<string, unknown>).xmclProductType ===
      "together_home_subscription";
});

if (matches.length > 0) {
  console.log("Found existing Together Home subscription product(s):");
  for (const m of matches) {
    console.log(`  WAFFO_PLUS_SUBSCRIPTION_PRODUCT_ID=${m.id} (${m.name})`);
  }
  Deno.exit(0);
}

const createInput = {
  storeId,
  name: "XMCL Together Home",
  description: "Monthly P2P relay & AI assistant allowance for XMCL.",
  currency: "USD",
  price: "2.99",
  billingCycle: BillingCycle.Monthly,
  taxCategory: TaxCategory.SaaS,
  metadata: {
    xmclProductType: "together_home_subscription",
    offerId: "xmcl-plus",
  },
};

if (!apply) {
  console.log("[dry-run] Would create Waffo subscriptionProduct:");
  console.log(JSON.stringify(createInput, null, 2));
  console.log("Re-run with --apply to create it.");
  Deno.exit(0);
}

const created = await client.products.createSubscription(createInput);
console.log("Created Together Home subscription product:");
console.log(`  WAFFO_PLUS_SUBSCRIPTION_PRODUCT_ID=${created.id}`);
