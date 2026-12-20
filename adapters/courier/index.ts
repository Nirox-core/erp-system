/**
 * Adapter factory. Sandbox connections always get the simulator, live connections always get the
 * live adapter, local transport gets the manual adapter. There is no fallback between them.
 */
import { renderManifest, renderShippingLabel } from "../../lib/logistics/label.ts";

import { COURIERS } from "./registry.ts";
import { SandboxCourierAdapter } from "./sandbox.ts";
import {
  courierFailure,
  type CourierAdapter,
  type CourierMode,
  type CourierProfile,
  type CourierProviderId,
  type CourierRegion,
  type CourierResult,
  type CourierShipment,
  type CourierWebhook,
  type ManifestInput,
  type TrackingEvent,
} from "./types.ts";
import { parseSignedWebhook } from "./webhook.ts";

export type CourierTarget = {
  provider: CourierProviderId;
  profile: CourierProfile;
  region: CourierRegion;
  connectionId: string;
  sandbox: boolean;
};

const unsupported = (message: string): CourierResult<never> => courierFailure("not_supported", message);

/**
 * Live carriers. Fails closed in order: deployment switch off -> courier_live_not_enabled; no keys
 * -> credentials_missing; keys present -> not_supported.
 * KNOWN BOUNDARY: each carrier's HTTP transport is written and verified against a real account
 * before COURIER_LIVE_ENABLED is turned on. Nothing here ever returns a simulated success.
 */
class LiveCourierAdapter implements CourierAdapter {
  readonly mode: CourierMode = "live";
  readonly providerId: CourierProviderId;
  readonly profile: CourierProfile;
  readonly region: CourierRegion;
  private readonly auth: Readonly<Record<string, string>> | null;
  private readonly enabled: boolean;

  constructor(target: CourierTarget, auth: Readonly<Record<string, string>> | null, enabled: boolean) {
    this.providerId = target.provider;
    this.profile = target.profile;
    this.region = target.region;
    this.auth = auth;
    this.enabled = enabled;
  }

  private async closed(): Promise<CourierResult<never>> {
    if (!this.enabled) return courierFailure("courier_live_not_enabled", "Live courier calls are not enabled on this deployment");
    const missing = COURIERS[this.providerId].credentialFields.some((f) => !this.auth?.[f.key]);
    if (missing) return courierFailure("credentials_missing", "Courier keys are missing or incomplete");
    return unsupported("Live calls for this carrier are not available yet");
  }

  testConnection = () => this.closed();
  checkServiceability = () => this.closed();
  getRates = () => this.closed();
  createShipment = () => this.closed();
  generateLabel = () => this.closed();
  schedulePickup = () => this.closed();
  generateManifest = () => this.closed();
  cancelShipment = () => this.closed();
  getTracking = () => this.closed();
  submitNdrAction = () => this.closed();

  async handleTrackingWebhook(input: CourierWebhook): Promise<CourierResult<TrackingEvent[]>> {
    if (!this.enabled) return courierFailure("courier_live_not_enabled", "Live courier calls are not enabled on this deployment");
    return parseSignedWebhook(input);
  }
}

/** Local / B2B transport without an API: documents are printed here, tracking is entered by hand. */
class ManualTransportAdapter implements CourierAdapter {
  readonly mode: CourierMode = "manual";
  readonly providerId = "manual_transport" as const;
  readonly profile: CourierProfile;
  readonly region: CourierRegion;

  constructor(profile: CourierProfile, region: CourierRegion) {
    this.profile = profile;
    this.region = region;
  }

  async testConnection(): Promise<CourierResult<{ accountRef: string | null }>> {
    return { ok: true, data: { accountRef: null } };
  }
  async checkServiceability() {
    return { ok: true as const, data: { serviceable: true, prepaid: true, cod: true, reversePickup: true, zone: null } };
  }
  /** Freight is agreed with the transporter and entered at dispatch. */
  async getRates(): Promise<CourierResult<[]>> {
    return { ok: true, data: [] };
  }
  async createShipment() {
    return unsupported("Local transport is booked directly in the ERP");
  }
  async generateLabel(shipment: CourierShipment): Promise<CourierResult<{ pdf: Uint8Array }>> {
    return { ok: true, data: { pdf: renderShippingLabel(shipment, { sandbox: false }) } };
  }
  async schedulePickup(input: { shipment: CourierShipment; pickupAt: string }) {
    return { ok: true as const, data: { reference: input.shipment.awb ?? input.shipment.id, pickupAt: input.pickupAt } };
  }
  async generateManifest(input: ManifestInput): Promise<CourierResult<{ pdf: Uint8Array }>> {
    return { ok: true, data: { pdf: renderManifest(input) } };
  }
  async cancelShipment(): Promise<CourierResult<{ cancelled: true }>> {
    return { ok: true, data: { cancelled: true } };
  }
  async getTracking(): Promise<CourierResult<[]>> {
    return { ok: true, data: [] };
  }
  async handleTrackingWebhook() {
    return unsupported("Local transport has no webhook");
  }
  async submitNdrAction(): Promise<CourierResult<{ events: TrackingEvent[] }>> {
    return { ok: true, data: { events: [] } };
  }
}

export function createCourierAdapter(
  target: CourierTarget,
  live: { enabled: boolean; auth: Readonly<Record<string, string>> | null }
): CourierAdapter {
  if (target.provider === "manual_transport") return new ManualTransportAdapter(target.profile, target.region);
  if (target.sandbox) return new SandboxCourierAdapter(target.provider, target.profile, target.region, target.connectionId);
  return new LiveCourierAdapter(target, live.auth, live.enabled);
}
