import { timingSafeEqual } from "node:crypto";
import { AccountError } from "../account.ts";
import {
  type BillingService,
  requireNonNegativeSafeInteger,
  requirePositiveSafeInteger,
} from "../billing.ts";
import type { BillingState, BillingStore, LedgerEntry } from "../ledger.ts";

export function addCalendarMonth(value: Date): Date {
  const next = new Date(value);
  const day = next.getUTCDate();
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const lastDay = new Date(
    Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0),
  ).getUTCDate();
  next.setUTCDate(Math.min(day, lastDay));
  return next;
}


export function checkedMoneyInteger(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AccountError(422, "unsafe_amount");
  }
  return Number(value);
}

export function exactNumerator(hourlyMinor: number, seconds: number): bigint {
  requirePositiveSafeInteger(hourlyMinor, "invalid_rate");
  requireNonNegativeSafeInteger(seconds, "invalid_duration");
  return BigInt(hourlyMinor) * BigInt(seconds);
}

export function scopeKey(accountId: string, operation: string, key: string) {
  return `${accountId}:dedicated_v1:${operation}:${key}`;
}

export function appendLedger(state: BillingState, entry: LedgerEntry) {
  state.ledger.push(entry);
}

export function safeTokenEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function balanceOf(state: BillingState, accountId: string) {
  let entry = state.balances.get(accountId);
  if (!entry) {
    entry = { availableMinor: 0, reservedMinor: 0 };
    state.balances.set(accountId, entry);
  }
  return entry;
}


export function poolBalanceOf(state: BillingState, serviceId: string) {
  let entry = state.dedicatedPoolBalances.get(serviceId);
  if (!entry) {
    entry = { availableMinor: 0, reservedMinor: 0 };
    state.dedicatedPoolBalances.set(serviceId, entry);
  }
  return entry;
}

export function appendPoolLedger(
  state: BillingState,
  entry: import("../ledger.ts").DedicatedPoolLedgerEntry,
) {
  state.dedicatedPoolLedger.push(entry);
}

export function createDedicatedRentalV1BillingHelpers(
  store: BillingStore,
  billing: BillingService,
) {
  return { store, billing };
}
