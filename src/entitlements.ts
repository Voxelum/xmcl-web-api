import type { BillingStore } from "./ledger.ts";
import type { DedicatedV1ServiceRecord } from "./dedicatedRentalV1.ts";
import type { XmclPlusSubscription } from "./xmclPlus.ts";

interface LegacySharedHostingSubscription {
  accountId: string;
  status: string;
  currentPeriodEndsAt: string;
}

export interface AccountEntitlements {
  ai: boolean;
  turn: boolean;
}

export class BillingEntitlementReader {
  constructor(
    private readonly store: BillingStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async read(accountId: string): Promise<AccountEntitlements> {
    const now = this.now().getTime();
    return await this.store.read((state) => {
      const plus = [...state.plusSubscriptions.values()]
        .map((value) => value as XmclPlusSubscription)
        .some((subscription) =>
          subscription.accountId === accountId &&
          subscription.status === "active" &&
          Date.parse(subscription.currentPeriodEndsAt) > now
        );
      const hosting = [...state.sharedHostingSubscriptions.values()]
        .map((value) => value as LegacySharedHostingSubscription)
        .some((subscription) =>
          subscription.accountId === accountId &&
          subscription.status === "active" &&
          Date.parse(subscription.currentPeriodEndsAt) > now
        );
      const dedicated = [...state.dedicatedV1Services.values()]
        .map((value) => value as DedicatedV1ServiceRecord)
        .some((service) =>
          service.accountId === accountId &&
          service.status === "active" &&
          Date.parse(service.currentPeriodEndsAt) > now
        );
      return {
        ai: plus || hosting || dedicated,
        turn: plus,
      };
    });
  }
}
