import "server-only";

import { createHash } from "node:crypto";

import {
  BillingNotConfiguredError,
  type BillingAdapter,
  type BillingMode,
  type BillingProvider,
  type SubscriptionRequest,
  type SubscriptionResult,
} from "./types";

export * from "./types";

/**
 * Sandbox simulator shared by both providers: deterministic references derived from the
 * idempotency key, so a retried request maps to the same simulated subscription.
 */
function sandboxRef(prefix: string, request: SubscriptionRequest): string {
  const digest = createHash("sha256").update(request.idempotencyKey).digest("hex").slice(0, 24);
  return `${prefix}_${digest}`;
}

class RazorpayBillingAdapter implements BillingAdapter {
  readonly provider: BillingProvider = "razorpay";
  constructor(readonly mode: BillingMode) {}

  supportsCurrency(currency: string): boolean {
    return currency === "INR";
  }

  async createOrUpdateSubscription(request: SubscriptionRequest): Promise<SubscriptionResult> {
    if (this.mode === "live") {
      // Phase 2 boundary: live Razorpay Subscriptions (UPI AutoPay) needs key_id/key_secret +
      // an encrypted webhook secret; wired when credentials are provisioned.
      throw new BillingNotConfiguredError(this.provider);
    }
    return {
      provider: this.provider,
      mode: this.mode,
      externalRef: sandboxRef("sbx_rzp_sub", request),
      status: "active",
    };
  }
}

class StripeBillingAdapter implements BillingAdapter {
  readonly provider: BillingProvider = "stripe";
  constructor(readonly mode: BillingMode) {}

  supportsCurrency(currency: string): boolean {
    return /^[A-Z]{3}$/.test(currency);
  }

  async createOrUpdateSubscription(request: SubscriptionRequest): Promise<SubscriptionResult> {
    if (this.mode === "live") {
      throw new BillingNotConfiguredError(this.provider);
    }
    return {
      provider: this.provider,
      mode: this.mode,
      externalRef: sandboxRef("sbx_stripe_sub", request),
      status: "active",
    };
  }
}

/**
 * Fail closed: an unset BILLING_MODE never silently becomes the sandbox simulator in
 * production. (The database independently refuses sandbox records for non-sandbox tenants.)
 */
export function billingMode(): BillingMode {
  const mode = process.env.BILLING_MODE;
  if (mode === "live" || mode === "sandbox") return mode;
  // Unset in production => "live", whose adapters throw BillingNotConfiguredError until wired.
  return process.env.NODE_ENV === "production" ? "live" : "sandbox";
}

/** India + INR -> Razorpay; everyone else -> Stripe (or a Merchant of Record later). */
export function billingAdapterFor(countryCode: string, currency: string): BillingAdapter {
  const mode = billingMode();
  if (countryCode === "IN" && currency === "INR") return new RazorpayBillingAdapter(mode);
  return new StripeBillingAdapter(mode);
}
