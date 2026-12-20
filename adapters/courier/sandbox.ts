/**
 * Full-Stack Sandbox Simulator for couriers. Deterministic, no network, no credentials:
 *  - postal code rules: ends in `000` = not serviceable, `999` = no COD, `888` = no reverse pickup;
 *    `SBX-DOWN` in the order number simulates a retryable 503;
 *  - AWBs derive from the shipment id, so a retried booking returns the same number;
 *  - labels / manifests are real printable PDFs with scannable Code 128 barcodes, marked as test;
 *  - status changes come from the simulator action (app.rpc_shipment_record_event) or a signed webhook.
 * Only used for `sandbox` connections; live connections never fall back to it.
 */
import { createHash } from "node:crypto";

import { renderManifest, renderShippingLabel } from "../../lib/logistics/label.ts";
import { currencyMinorUnits, divRound, formatUnits, parseUnits, roundUnits } from "../../lib/money/decimal.ts";

import { COURIERS } from "./registry.ts";
import {
  courierFailure,
  type Booking,
  type CourierAdapter,
  type CourierProfile,
  type CourierProviderId,
  type CourierRegion,
  type CourierResult,
  type CourierShipment,
  type CourierWebhook,
  type ManifestInput,
  type NdrSubmission,
  type RateQuote,
  type RateRequest,
  type Serviceability,
  type ServiceabilityRequest,
  type ShippingZone,
  type TrackingEvent,
} from "./types.ts";
import { parseSignedWebhook } from "./webhook.ts";

const DAY_MS = 86_400_000;
const POSTAL: Record<string, RegExp> = {
  IN: /^[1-9]\d{5}$/,
  US: /^\d{5}(-\d{4})?$/,
  GB: /^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/i,
  DE: /^\d{5}$/,
  FR: /^\d{5}$/,
};
const ANY_POSTAL = /^[A-Za-z0-9][A-Za-z0-9 -]{1,11}$/;
const COD_COUNTRIES = new Set(["IN", "AE"]);

/** Tariff per region: [currency, first 0.5 kg, each extra 0.5 kg, flat COD fee], major units. */
const TARIFF: Record<CourierRegion, readonly [string, string, string, string]> = {
  IN: ["INR", "45", "22", "35"],
  US: ["USD", "6.5", "1.2", "0"],
  UK: ["GBP", "4.2", "0.8", "0"],
  EU: ["EUR", "5.5", "1", "0"],
  AE: ["AED", "18", "4", "10"],
  GLOBAL: ["USD", "14", "5", "0"],
};
const ZONE_PCT: Record<ShippingZone, number> = { local: 80, regional: 100, national: 140, international: 420 };
const ZONE_DAYS: Record<ShippingZone, number> = { local: 0, regional: 0, national: 1, international: 4 };

function zoneFor(input: ServiceabilityRequest): ShippingZone {
  const from = input.origin;
  const to = input.destination;
  if (from.countryCode.toUpperCase() !== to.countryCode.toUpperCase()) return "international";
  const a = from.postalCode.toUpperCase();
  const b = to.postalCode.toUpperCase();
  if (a.slice(0, 3) === b.slice(0, 3)) return "local";
  return a.charAt(0) === b.charAt(0) ? "regional" : "national";
}

export class SandboxCourierAdapter implements CourierAdapter {
  readonly mode = "sandbox" as const;
  readonly providerId: CourierProviderId;
  readonly profile: CourierProfile;
  readonly region: CourierRegion;
  private readonly connectionId: string;

  constructor(providerId: CourierProviderId, profile: CourierProfile, region: CourierRegion, connectionId: string) {
    this.providerId = providerId;
    this.profile = profile;
    this.region = region;
    this.connectionId = connectionId;
  }

  private digest(value: string, length: number): string {
    return createHash("sha256").update(`${this.connectionId}:${value}`).digest("hex").slice(0, length).toUpperCase();
  }

  private outage(orderNumber: string): CourierResult<never> | null {
    return orderNumber.includes("SBX-DOWN") ? courierFailure("courier_unavailable", "Sandbox: carrier unavailable (503)", true, 503) : null;
  }

  async testConnection(): Promise<CourierResult<{ accountRef: string | null }>> {
    return { ok: true, data: { accountRef: "sandbox" }, httpStatus: 200 };
  }

  async checkServiceability(input: ServiceabilityRequest): Promise<CourierResult<Serviceability>> {
    const to = input.destination.postalCode.trim();
    const country = input.destination.countryCode.toUpperCase();
    const valid = (POSTAL[country] ?? ANY_POSTAL).test(to);
    if (!valid || to.endsWith("000")) {
      return { ok: true, data: { serviceable: false, prepaid: false, cod: false, reversePickup: false, zone: null }, httpStatus: 200 };
    }
    const zone = zoneFor(input);
    const domestic = zone !== "international";
    return {
      ok: true,
      data: {
        serviceable: true,
        prepaid: true,
        cod: domestic && COD_COUNTRIES.has(country) && !to.endsWith("999"),
        reversePickup: domestic && !to.endsWith("888"),
        zone,
      },
      httpStatus: 200,
    };
  }

  async getRates(input: RateRequest): Promise<CourierResult<RateQuote[]>> {
    const area = await this.checkServiceability(input);
    if (!area.ok) return area;
    const { serviceable, cod, zone } = area.data;
    if (!serviceable || !zone) return courierFailure("not_serviceable", "Destination is not serviceable");
    if (input.paymentMode === "cod" && !cod) return courierFailure("not_serviceable", "Cash on delivery is not available for this destination");

    const [currency, base, perSlab, codFlat] = TARIFF[this.region];
    const decimals = currencyMinorUnits(currency);
    const weight = parseUnits(input.billableWeightKg);
    const slab = parseUnits("0.5");
    const one = BigInt(1);
    const slabs = weight <= slab ? one : (weight + slab - one) / slab;
    const tariff = parseUnits(base) + parseUnits(perSlab) * (slabs - one);
    const codFee = input.paymentMode === "cod" ? parseUnits(codFlat) : BigInt(0);
    const now = Date.now();

    const quotes = COURIERS[this.providerId].services
      .filter((s) => s.profile === this.profile)
      .map((s): RateQuote => {
        const freight = roundUnits(divRound(tariff * BigInt(s.pricePct) * BigInt(ZONE_PCT[zone]), BigInt(10_000)), decimals);
        const maxDays = s.maxDays + ZONE_DAYS[zone];
        return {
          serviceCode: s.code,
          serviceName: s.name,
          carrier: COURIERS[this.providerId].name,
          amount: formatUnits(freight + codFee, decimals),
          codFee: formatUnits(codFee, decimals),
          currency,
          zone,
          minDays: s.minDays + ZONE_DAYS[zone],
          maxDays,
          estimatedDeliveryAt: new Date(now + maxDays * DAY_MS).toISOString(),
        };
      });
    return { ok: true, data: quotes, httpStatus: 200 };
  }

  async createShipment(shipment: CourierShipment): Promise<CourierResult<Booking>> {
    const down = this.outage(shipment.orderNumber);
    if (down) return down;
    if (!shipment.to.postalCode || !shipment.to.countryCode || shipment.boxes.length === 0) {
      return courierFailure("validation_failed", "Destination postal code, country and at least one carton are required", false, 400);
    }
    const area = await this.checkServiceability({
      origin: { postalCode: shipment.from.postalCode ?? "", countryCode: shipment.from.countryCode ?? shipment.to.countryCode },
      destination: { postalCode: shipment.to.postalCode, countryCode: shipment.to.countryCode },
    });
    if (!area.ok) return area;
    if (!area.data.serviceable || (shipment.paymentMode === "cod" && !area.data.cod)) {
      return courierFailure("not_serviceable", "Destination is not serviceable for this payment type", false, 422);
    }
    const prefix = COURIERS[this.providerId].awbPrefix;
    const awb = `SBX${prefix}${this.digest(`awb:${shipment.id}`, 12)}`;
    return {
      ok: true,
      data: {
        awb,
        childAwbs: shipment.boxes.length > 1 ? shipment.boxes.map((b) => `${awb}-${b.number}`) : [],
        carrier: COURIERS[this.providerId].name,
        courierReference: `SBXREF-${this.digest(`ref:${shipment.id}`, 8)}`,
        estimatedDeliveryAt: null,
      },
      httpStatus: 201,
    };
  }

  async generateLabel(shipment: CourierShipment): Promise<CourierResult<{ pdf: Uint8Array }>> {
    if (!shipment.awb) return courierFailure("validation_failed", "Shipment has no AWB yet", false, 400);
    return { ok: true, data: { pdf: renderShippingLabel(shipment, { sandbox: true }) }, httpStatus: 200 };
  }

  async schedulePickup(input: { shipment: CourierShipment; pickupAt: string }): Promise<CourierResult<{ reference: string; pickupAt: string }>> {
    const down = this.outage(input.shipment.orderNumber);
    if (down) return down;
    return { ok: true, data: { reference: `SBXPU-${this.digest(`pu:${input.shipment.id}`, 8)}`, pickupAt: input.pickupAt }, httpStatus: 200 };
  }

  async generateManifest(input: ManifestInput): Promise<CourierResult<{ pdf: Uint8Array }>> {
    return { ok: true, data: { pdf: renderManifest({ ...input, sandbox: true }) }, httpStatus: 200 };
  }

  async cancelShipment(shipment: CourierShipment): Promise<CourierResult<{ cancelled: true }>> {
    return this.outage(shipment.orderNumber) ?? { ok: true, data: { cancelled: true }, httpStatus: 200 };
  }

  /** Sandbox shipments advance through the simulator action, so a poll finds nothing new. */
  async getTracking(): Promise<CourierResult<TrackingEvent[]>> {
    return { ok: true, data: [], httpStatus: 200 };
  }

  async handleTrackingWebhook(input: CourierWebhook): Promise<CourierResult<TrackingEvent[]>> {
    return parseSignedWebhook(input);
  }

  async submitNdrAction(input: NdrSubmission): Promise<CourierResult<{ events: TrackingEvent[] }>> {
    const down = this.outage(input.shipment.orderNumber);
    if (down) return down;
    const rto = input.action === "confirm_rto";
    return {
      ok: true,
      data: {
        events: [
          {
            awb: input.shipment.awb ?? "",
            status: rto ? "rto_in_transit" : "out_for_delivery",
            eventCode: rto ? "rto_confirmed" : "reattempt",
            eventAt: new Date().toISOString(),
            location: null,
            description: rto ? "Return to origin started" : "Delivery will be attempted again",
            reasonCode: null,
            attempt: null,
            dedupeKey: `ndr:${input.idempotencyKey}`,
          },
        ],
      },
      httpStatus: 200,
    };
  }
}
