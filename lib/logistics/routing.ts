/** Who ships an order. Mirrors app.order_shipping_route() in migration 020, which enforces it. Pure. */
export type ShippingMode = "self_ship" | "marketplace_managed";
export type ShipmentRoute = "courier" | "manual" | "marketplace";

/** Channels that always ship through their own carrier (Ekart, Meesho logistics). */
const ALWAYS_MANAGED = new Set(["flipkart", "meesho"]);

export function orderShippingMode(order: { source: string; channel: string; shippingMode: ShippingMode | null }): ShippingMode {
  if (order.source !== "marketplace") return "self_ship";
  if (ALWAYS_MANAGED.has(order.channel)) return "marketplace_managed";
  // Amazon defaults to managed (FBA / Easy Ship): a manager marks the self-ship ones.
  return order.shippingMode ?? (order.channel === "amazon" ? "marketplace_managed" : "self_ship");
}

export function canChangeShippingMode(order: { source: string; channel: string }): boolean {
  return order.source === "marketplace" && !ALWAYS_MANAGED.has(order.channel);
}

/** Configured public origin (NEXT_PUBLIC_APP_URL, else APP_PUBLIC_URL). Undefined when unset or unusable. */
export function configuredAppOrigin(...candidates: (string | undefined)[]): string | undefined {
  for (const value of candidates) {
    if (!value) continue;
    try {
      const url = new URL(value);
      if (url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1") return url.origin;
    } catch {
      // Not a URL: try the next candidate.
    }
  }
  return undefined;
}

/** Branded buyer link for marketplace write-back; null when no public origin is configured. */
export function trackingUrl(baseUrl: string | undefined, slug: string, awb: string): string | null {
  if (!baseUrl) return null;
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    // Misconfigured base URL: send no link rather than a broken one.
    return null;
  }
  if (base.protocol !== "https:" && base.hostname !== "localhost" && base.hostname !== "127.0.0.1") return null;
  return new URL(`/track/${encodeURIComponent(slug)}/${encodeURIComponent(awb)}`, base).toString();
}
