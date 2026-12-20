/**
 * Buyer-facing tracking DTO (pure). An allowlist on top of app.public_tracking_get(): unknown keys
 * are dropped, and the `server` block (tenant id, logo path) is split off so it cannot be serialized
 * to a browser by accident.
 */
import { z } from "zod";

const AWB = /^[A-Za-z0-9][A-Za-z0-9._-]{3,59}$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isTrackingLinkShape(slug: string, awb: string): boolean {
  return SLUG.test(slug) && AWB.test(awb);
}

export const PUBLIC_STATUSES = [
  "created", "pickup_scheduled", "picked_up", "in_transit", "out_for_delivery", "delivered", "ndr",
  "rto_in_transit", "rto_delivered", "rto_received", "lost", "cancelled",
] as const;
const status = z.enum(PUBLIC_STATUSES);

const payloadSchema = z.object({
  awb: z.string().regex(AWB),
  carrier: z.string().nullable(),
  status,
  estimated_delivery_at: z.string().nullable(),
  delivered_at: z.string().nullable(),
  box_count: z.number().int(),
  sandbox: z.boolean(),
  destination: z.object({ city: z.string().nullable(), region: z.string().nullable(), country: z.string().nullable() }),
  seller: z.object({
    name: z.string(),
    accent_color: z.string().nullable(),
    support_email: z.string().nullable(),
    support_phone: z.string().nullable(),
  }),
  events: z.array(z.object({ status, at: z.string(), location: z.string().nullable() })).max(100),
  server: z.object({ tenant_id: z.string().uuid(), logo_path: z.string().nullable(), timezone: z.string().nullable() }),
});

export type PublicTrackingDto = {
  awb: string;
  carrier: string | null;
  status: (typeof PUBLIC_STATUSES)[number];
  estimatedDeliveryAt: string | null;
  deliveredAt: string | null;
  boxCount: number;
  sandbox: boolean;
  /** City is masked ("Pu•••"). */
  destination: { city: string | null; region: string | null; country: string | null };
  seller: { name: string; accentColor: string | null; supportEmail: string | null; supportPhone: string | null; logoUrl: string | null };
  events: { status: (typeof PUBLIC_STATUSES)[number]; at: string; location: string | null }[];
};
export type PublicTrackingServerRef = { tenantId: string; logoPath: string | null; timeZone: string };

export function toPublicTracking(payload: unknown): { tracking: PublicTrackingDto; server: PublicTrackingServerRef } {
  const p = payloadSchema.parse(payload);
  return {
    tracking: {
      awb: p.awb,
      carrier: p.carrier,
      status: p.status,
      estimatedDeliveryAt: p.estimated_delivery_at,
      deliveredAt: p.delivered_at,
      boxCount: p.box_count,
      sandbox: p.sandbox,
      destination: { city: p.destination.city, region: p.destination.region, country: p.destination.country },
      seller: {
        name: p.seller.name,
        accentColor: p.seller.accent_color,
        supportEmail: p.seller.support_email,
        supportPhone: p.seller.support_phone,
        logoUrl: null,
      },
      events: p.events.map((e) => ({ status: e.status, at: e.at, location: e.location })),
    },
    server: { tenantId: p.server.tenant_id, logoPath: p.server.logo_path, timeZone: p.server.timezone ?? "UTC" },
  };
}
