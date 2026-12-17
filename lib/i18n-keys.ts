/** Narrow free-form DB enums to known message keys, falling back to "other". */
const ORDER_STATUSES = ["pending", "shipped", "delivered", "cancelled", "rto"] as const;
const CHANNEL_KEYS = ["amazon", "flipkart", "shopify", "woocommerce", "pos", "b2b", "sandbox_simulator"] as const;

export type OrderStatusKey = (typeof ORDER_STATUSES)[number] | "other";
export type ChannelKey = (typeof CHANNEL_KEYS)[number] | "other";

export function orderStatusKey(status: string): OrderStatusKey {
  return (ORDER_STATUSES as readonly string[]).includes(status) ? (status as OrderStatusKey) : "other";
}

export function channelKey(channel: string): ChannelKey {
  return (CHANNEL_KEYS as readonly string[]).includes(channel) ? (channel as ChannelKey) : "other";
}
