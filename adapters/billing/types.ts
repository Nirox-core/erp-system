/** Phase 2: Razorpay (IN) + Stripe (global) billing adapter. */
export interface BillingAdapter {
  readonly provider: "razorpay" | "stripe";
}