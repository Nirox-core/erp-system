/** Client-safe; kept apart from the schemas so that lib/search loads in plain Node tests. */
export const SHIPMENT_STATUSES = [
  "pending", "created", "pickup_scheduled", "picked_up", "in_transit", "out_for_delivery", "delivered", "ndr",
  "rto_in_transit", "rto_delivered", "rto_received", "lost", "cancelled", "failed",
] as const;
