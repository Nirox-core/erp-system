/** Phase 2: Razorpay (IN / INR / UPI AutoPay) + Stripe (global) billing adapter. */
export type BillingProvider = "razorpay" | "stripe";

export type BillingMode = "sandbox" | "live";

export type SubscriptionRequest = {
  /** Server-derived tenant id (verified session), never client input. */
  tenantId: string;
  planCode: string;
  currency: string;
  /** Price in integer minor units for `currency`; null when the plan is not priced in it. */
  amountMinor: number | null;
  /** Deterministic per (tenant, plan, period) so retries never double-subscribe. */
  idempotencyKey: string;
};

export type SubscriptionResult = {
  provider: BillingProvider;
  mode: BillingMode;
  /** Provider subscription reference (`sub_...`). */
  externalRef: string;
  status: "active" | "pending_authorization";
};

export interface BillingAdapter {
  readonly provider: BillingProvider;
  readonly mode: BillingMode;
  /** ISO-4217 currencies this provider can charge in. */
  supportsCurrency(currency: string): boolean;
  createOrUpdateSubscription(request: SubscriptionRequest): Promise<SubscriptionResult>;
}

export class BillingNotConfiguredError extends Error {
  constructor(provider: BillingProvider) {
    super(`${provider} live billing is not configured; Sandbox Mode only until credentials are provisioned.`);
    this.name = "BillingNotConfiguredError";
  }
}
