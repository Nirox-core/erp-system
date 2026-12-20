/**
 * Phase 6: region-aware courier adapter contract.
 *
 * Pure types (no server-only imports) so the simulator, webhook parser and unit tests load this file
 * directly. Adapters never receive cost prices, margins or internal notes, and never see more than
 * one connection's decrypted credentials.
 */
export const COURIER_REGIONS = ["IN", "US", "UK", "EU", "AE", "GLOBAL"] as const;
export type CourierRegion = (typeof COURIER_REGIONS)[number];

export const COURIER_PROVIDER_IDS = [
  "shiprocket",
  "delhivery",
  "bluedart",
  "dtdc",
  "shipengine",
  "easypost",
  "shippo",
  "dhl",
  "fedex",
  "ups",
  "usps",
  "aramex",
  "royal_mail",
  "dpd",
  "manual_transport",
] as const;
export type CourierProviderId = (typeof COURIER_PROVIDER_IDS)[number];

/** One carrier can hold several credential profiles (e.g. Delhivery express + Delhivery surface). */
export const COURIER_PROFILES = ["b2c_express", "b2b_surface"] as const;
export type CourierProfile = (typeof COURIER_PROFILES)[number];

export type CourierMode = "sandbox" | "live" | "manual";
export type VolumetricUnit = "cm3_per_kg" | "in3_per_lb";
export type LabelFormat = "thermal_4x6" | "a4";
export type PaymentMode = "prepaid" | "cod" | "credit";

/** Carrier-reported states (a shipment also has internal states: pending, rto_received, failed). */
export const CARRIER_STATUSES = [
  "created",
  "pickup_scheduled",
  "picked_up",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "ndr",
  "rto_in_transit",
  "rto_delivered",
  "lost",
  "cancelled",
] as const;
export type CarrierStatus = (typeof CARRIER_STATUSES)[number];

export const NDR_ACTIONS = ["reattempt", "update_contact", "confirm_rto"] as const;
export type NdrAction = (typeof NDR_ACTIONS)[number];

export type CourierErrorCode =
  | "courier_live_not_enabled"
  | "credentials_missing"
  | "credentials_invalid"
  | "credentials_unavailable"
  | "not_serviceable"
  | "validation_failed"
  | "rate_limited"
  | "courier_unavailable"
  | "not_supported"
  | "signature_invalid"
  | "payload_invalid";

export type CourierError = {
  code: CourierErrorCode;
  /** Safe for sync_logs / UI: never contains credentials or buyer PII. */
  message: string;
  retryable: boolean;
  httpStatus?: number;
};

export type CourierResult<T> = { ok: true; data: T; httpStatus?: number } | { ok: false; error: CourierError };

export type Place = { postalCode: string; countryCode: string; region?: string | null };

export type ServiceabilityRequest = { origin: Place; destination: Place };
export type Serviceability = { serviceable: boolean; prepaid: boolean; cod: boolean; reversePickup: boolean; zone: ShippingZone | null };
export type ShippingZone = "local" | "regional" | "national" | "international";

/** Weights and money are decimal strings (NUMERIC), never JS floats. */
export type RateRequest = ServiceabilityRequest & { billableWeightKg: string; paymentMode: PaymentMode; codAmount: string };
export type RateQuote = {
  serviceCode: string;
  serviceName: string;
  carrier: string;
  /** Freight + COD fee. */
  amount: string;
  codFee: string;
  currency: string;
  zone: ShippingZone;
  minDays: number;
  maxDays: number;
  estimatedDeliveryAt: string;
};

export type Party = {
  name: string;
  phone: string | null;
  line1: string | null;
  line2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  countryCode: string | null;
};

export type CourierBox = {
  number: number;
  weightKg: string;
  lengthCm: string | null;
  widthCm: string | null;
  heightCm: string | null;
  childAwb: string | null;
};

export type CourierShipment = {
  /** ERP shipment id; also the idempotency reference sent to the carrier. */
  id: string;
  awb: string | null;
  carrier: string | null;
  serviceCode: string | null;
  serviceName: string | null;
  orderNumber: string;
  labelFormat: LabelFormat;
  paymentMode: PaymentMode;
  codAmount: string;
  currency: string | null;
  billableWeightKg: string | null;
  ewayBillNumber: string | null;
  from: Party;
  to: Party;
  boxes: CourierBox[];
};

export type Booking = {
  awb: string;
  childAwbs: string[];
  carrier: string;
  courierReference: string | null;
  estimatedDeliveryAt: string | null;
};

export type TrackingEvent = {
  awb: string;
  /** Null: the scan is kept as history but does not change the shipment state. */
  status: CarrierStatus | null;
  eventCode: string;
  eventAt: string;
  location: string | null;
  description: string | null;
  reasonCode: string | null;
  attempt: number | null;
  dedupeKey: string;
};

export type ManifestShipment = { awb: string; orderNumber: string; boxes: number; weightKg: string; destination: string; codAmount: string; currency: string | null };
export type ManifestInput = {
  manifestNumber: string;
  carrier: string;
  sellerName: string;
  location: string | null;
  createdAt: string;
  sandbox: boolean;
  shipments: ManifestShipment[];
};

export type CourierWebhook = { headers: Readonly<Record<string, string>>; rawBody: string; secret: string; now?: number };

export type NdrSubmission = {
  shipment: CourierShipment;
  action: NdrAction;
  /** Buyer's corrected contact for `update_contact`. */
  contact: { phone?: string; addressLine?: string; note?: string };
  idempotencyKey: string;
};

export interface CourierAdapter {
  readonly providerId: CourierProviderId;
  readonly profile: CourierProfile;
  readonly region: CourierRegion;
  readonly mode: CourierMode;
  testConnection(): Promise<CourierResult<{ accountRef: string | null }>>;
  checkServiceability(input: ServiceabilityRequest): Promise<CourierResult<Serviceability>>;
  getRates(input: RateRequest): Promise<CourierResult<RateQuote[]>>;
  /** Must be idempotent on `shipment.id`: a retry returns the same AWB. */
  createShipment(shipment: CourierShipment): Promise<CourierResult<Booking>>;
  generateLabel(shipment: CourierShipment): Promise<CourierResult<{ pdf: Uint8Array }>>;
  schedulePickup(input: { shipment: CourierShipment; pickupAt: string }): Promise<CourierResult<{ reference: string; pickupAt: string }>>;
  generateManifest(input: ManifestInput): Promise<CourierResult<{ pdf: Uint8Array }>>;
  cancelShipment(shipment: CourierShipment): Promise<CourierResult<{ cancelled: true }>>;
  /** Polling fallback for late or missing webhooks. */
  getTracking(input: { awb: string }): Promise<CourierResult<TrackingEvent[]>>;
  /** Verifies the signature first (constant time), then parses. Never throws on hostile input. */
  handleTrackingWebhook(input: CourierWebhook): Promise<CourierResult<TrackingEvent[]>>;
  /** Accepted actions may return events the carrier recorded immediately. */
  submitNdrAction(input: NdrSubmission): Promise<CourierResult<{ events: TrackingEvent[] }>>;
}

export function courierFailure(
  code: CourierErrorCode,
  message: string,
  retryable = false,
  httpStatus?: number
): { ok: false; error: CourierError } {
  return { ok: false, error: { code, message, retryable, ...(httpStatus ? { httpStatus } : {}) } };
}
