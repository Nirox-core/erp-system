/**
 * Client-safe DTOs for Phase 6. Weights and money are decimal strings. Freight cost appears only in
 * `freight` / `amount` fields, which are null without `logistics.view_cost`. No DTO carries keys,
 * ciphertext, or a corrected buyer contact.
 */
import type {
  CarrierStatus,
  CourierProfile,
  CourierProviderId,
  CourierRegion,
  LabelFormat,
  NdrAction,
  PaymentMode,
  ShippingZone,
  VolumetricUnit,
} from "@/adapters/courier/types";

import type { RuleConditions } from "./rules";
import type { ShipmentRoute, ShippingMode } from "./routing";

export type ShipmentStatus = Exclude<CarrierStatus, never> | "pending" | "rto_received" | "failed";
export type CourierStatus = "pending" | "connected" | "sandbox" | "error" | "disconnected";
export type Paged<T> = { rows: T[]; total: number; page: number; pageSize: number };

export type CourierConnectionDto = {
  id: string;
  provider: CourierProviderId;
  providerName: string;
  profile: CourierProfile;
  region: CourierRegion;
  sandbox: boolean;
  status: CourierStatus;
  displayName: string | null;
  accountRef: string | null;
  volumetricDivisor: string;
  volumetricUnit: VolumetricUnit;
  pickupWarehouseId: string | null;
  lastErrorCode: string | null;
  lastUsedAt: string | null;
  updatedAt: string;
  /** Null for roles that do not manage couriers. */
  secrets: {
    credentialsSet: boolean;
    preview: Record<string, string>;
    credentialsUpdatedAt: string | null;
    webhookSecretSet: boolean;
    webhookPath: string;
  } | null;
};

export type CourierCatalogEntry = {
  id: CourierProviderId;
  name: string;
  regions: readonly CourierRegion[];
  profiles: readonly CourierProfile[];
  credentialFields: { key: string; secret: boolean; maxLength: number }[];
  services: { code: string; name: string; profile: CourierProfile }[];
  volumetric: { divisor: string; unit: VolumetricUnit };
  liveCallsEnabled: boolean;
};

export type ShippingRuleDto = {
  id: string;
  name: string;
  priority: number;
  isActive: boolean;
  courierConnectionId: string;
  serviceCode: string | null;
  conditions: RuleConditions;
  createdAt: string;
  updatedAt: string;
};

export type DispatchQueueItem = {
  orderId: string;
  orderNumber: string | null;
  channel: string;
  source: string;
  paymentType: PaymentMode;
  isB2b: boolean;
  status: string;
  shippingMode: ShippingMode;
  canChangeShippingMode: boolean;
  stockShort: boolean;
  city: string | null;
  postalCode: string | null;
  countryCode: string | null;
  slaDueAt: string | null;
  placedAt: string | null;
  updatedAt: string;
};

export type ShipmentListItem = {
  id: string;
  orderId: string | null;
  orderNumber: string | null;
  awb: string | null;
  carrier: string | null;
  provider: string;
  route: ShipmentRoute;
  sandbox: boolean;
  status: ShipmentStatus;
  serviceName: string | null;
  paymentMode: PaymentMode;
  codAmount: string;
  currency: string | null;
  boxCount: number;
  billableWeightKg: string | null;
  destination: { city: string | null; region: string | null; postalCode: string | null; country: string | null };
  estimatedDeliveryAt: string | null;
  pickupAt: string | null;
  manifestId: string | null;
  hasLabel: boolean;
  cancelPending: boolean;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ShipmentDetail = ShipmentListItem & {
  labelFormat: LabelFormat;
  deadWeightKg: string | null;
  volumetricWeightKg: string | null;
  transporterName: string | null;
  vehicleNumber: string | null;
  lrNumber: string | null;
  ewayBillNumber: string | null;
  ewayBillValidUntil: string | null;
  pickupReference: string | null;
  cancelReason: string | null;
  /** Public tracking page; null without an AWB, after cancellation or once the link is revoked. */
  trackingPath: string | null;
  trackingRevoked: boolean;
  boxes: {
    number: number;
    weightKg: string;
    lengthCm: string | null;
    widthCm: string | null;
    heightCm: string | null;
    billableWeightKg: string | null;
    childAwb: string | null;
  }[];
  events: { id: string; status: CarrierStatus | null; code: string; at: string; location: string | null; description: string | null; source: string }[];
  ndr: NdrCaseDto[];
  freight: { quoted: string | null; billed: string | null; currency: string | null; codExpected: string; status: string } | null;
};

export type NdrCaseDto = {
  id: string;
  shipmentId: string;
  awb: string | null;
  carrier: string | null;
  orderNumber: string | null;
  status: "open" | "action_requested" | "action_submitted" | "resolved" | "rto";
  reasonCode: string | null;
  reason: string | null;
  attemptCount: number;
  lastAttemptAt: string | null;
  actionDeadlineAt: string | null;
  action: NdrAction | null;
  lastErrorCode: string | null;
  resolution: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ManifestDto = {
  id: string;
  manifestNumber: string;
  provider: string;
  carrier: string | null;
  status: "draft" | "handed_over";
  shipmentCount: number;
  handedOverAt: string | null;
  createdAt: string;
};

export type RtoCandidateDto = {
  shipmentId: string;
  awb: string;
  carrier: string | null;
  status: ShipmentStatus;
  receivable: boolean;
  orderId: string;
  orderNumber: string | null;
  items: RtoCandidateItemDto[];
  /** Today in the workspace's time zone. */
  today: string;
  /** Batches this order shipped that can still come back, for products that track expiry dates. */
  batches: { id: string; productId: string; batchNumber: string; expiryDate: string; quantity: string }[];
};

/**
 * One order line on the receiving desk. Combo / bundle lines also list their snapshot components so
 * each component can be graded Good / Damaged on its own (quantities in component units, capped
 * at shipped = fulfilled sets x qty per set). Simple lines have `components: []`.
 */
export type RtoCandidateItemDto = {
  orderItemId: string;
  productId: string | null;
  /** The good units need a batch (rtoReceiveSchema batches). Always false on a combo line: its components say it. */
  trackExpiry: boolean;
  sku: string | null;
  name: string;
  isBundle: boolean;
  shipped: string;
  received: string;
  remaining: string;
  components: RtoCandidateComponentDto[];
};

export type RtoCandidateComponentDto = {
  componentId: string;
  productId: string;
  trackExpiry: boolean;
  sku: string;
  name: string;
  qtyPerBundle: string;
  shipped: string;
  received: string;
  remaining: string;
};

export type RateOptionDto = {
  connectionId: string;
  provider: CourierProviderId;
  profile: CourierProfile;
  sandbox: boolean;
  carrier: string;
  serviceCode: string;
  serviceName: string;
  billableWeightKg: string;
  zone: ShippingZone;
  minDays: number;
  maxDays: number;
  estimatedDeliveryAt: string;
  currency: string;
  /** Null without logistics.view_cost; the flags below still rank the options. */
  amount: string | null;
  codFee: string | null;
  cheapest: boolean;
  fastest: boolean;
  recommended: boolean;
};
export type RateShopResult = {
  shippingMode: ShippingMode;
  options: RateOptionDto[];
  /** Accounts that gave no quote, with the reason code. */
  unavailable: { connectionId: string; provider: string; code: string }[];
  matchedRule: { id: string; name: string } | null;
};

export type ShipmentCreated = { shipmentId: string; status: ShipmentStatus; awb: string | null; jobId: string | null; sandbox: boolean; replayed: boolean };
export type BulkDispatchResult = { orderId: string; ok: boolean; shipmentId: string | null; error: string | null; detail: string | null }[];
