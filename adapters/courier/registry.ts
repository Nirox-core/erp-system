/**
 * Carrier catalog: regions, credential profiles, credential fields and service levels. Data only, no
 * secrets. `regions` mirrors app.courier_provider_valid() in migration 020 (a pgTAP case compares
 * the two through the region CHECK).
 */
import type { CourierProfile, CourierProviderId, CourierRegion, VolumetricUnit } from "./types.ts";

export type CourierCredentialField = { key: string; secret: boolean; maxLength: number };
export type CourierServiceDef = {
  code: string;
  name: string;
  profile: CourierProfile;
  /** Simulator speed and price level (percent of the base tariff). */
  minDays: number;
  maxDays: number;
  pricePct: number;
};
export type CourierDef = {
  id: CourierProviderId;
  name: string;
  regions: readonly CourierRegion[];
  profiles: readonly CourierProfile[];
  credentialFields: readonly CourierCredentialField[];
  /** Non-secret account field copied to external_account_ref for display. */
  accountRefField: string | null;
  services: readonly CourierServiceDef[];
  volumetric: { divisor: string; unit: VolumetricUnit };
  /** Short AWB prefix used by the simulator. */
  awbPrefix: string;
};

const ALL: readonly CourierRegion[] = ["IN", "US", "UK", "EU", "AE", "GLOBAL"];
const AGGREGATOR: readonly CourierRegion[] = ["US", "UK", "EU", "GLOBAL"];
const BOTH: readonly CourierProfile[] = ["b2c_express", "b2b_surface"];
const METRIC = { divisor: "5000", unit: "cm3_per_kg" } as const;
const IMPERIAL = { divisor: "139", unit: "in3_per_lb" } as const;

const secret = (key: string): CourierCredentialField => ({ key, secret: true, maxLength: 2048 });
const ident = (key: string): CourierCredentialField => ({ key, secret: false, maxLength: 120 });

const express = (code: string, name: string, minDays: number, maxDays: number, pricePct: number): CourierServiceDef => ({
  code, name, profile: "b2c_express", minDays, maxDays, pricePct,
});
const surface = (code: string, name: string, minDays: number, maxDays: number, pricePct: number): CourierServiceDef => ({
  code, name, profile: "b2b_surface", minDays, maxDays, pricePct,
});

export const COURIERS: Readonly<Record<CourierProviderId, CourierDef>> = {
  shiprocket: {
    id: "shiprocket", name: "Shiprocket", regions: ["IN"], profiles: BOTH, accountRefField: "email",
    credentialFields: [ident("email"), secret("password")],
    services: [express("sr_express", "Shiprocket Express", 2, 4, 105), express("sr_surface", "Shiprocket Surface", 4, 7, 80), surface("sr_cargo", "Shiprocket Cargo LTL", 5, 9, 60)],
    volumetric: METRIC, awbPrefix: "SR",
  },
  delhivery: {
    id: "delhivery", name: "Delhivery", regions: ["IN"], profiles: BOTH, accountRefField: "clientName",
    credentialFields: [ident("clientName"), secret("apiToken")],
    services: [express("dlv_express", "Delhivery Express", 1, 3, 110), express("dlv_surface", "Delhivery Surface", 3, 6, 78), surface("dlv_ltl", "Delhivery B2B LTL", 4, 8, 55)],
    volumetric: METRIC, awbPrefix: "DL",
  },
  bluedart: {
    id: "bluedart", name: "Blue Dart", regions: ["IN"], profiles: BOTH, accountRefField: "customerCode",
    credentialFields: [ident("customerCode"), ident("loginId"), secret("licenceKey")],
    services: [express("bd_apex", "Blue Dart Apex", 1, 2, 145), surface("bd_surfaceline", "Blue Dart Surfaceline", 3, 6, 85)],
    volumetric: METRIC, awbPrefix: "BD",
  },
  dtdc: {
    id: "dtdc", name: "DTDC", regions: ["IN"], profiles: BOTH, accountRefField: "customerCode",
    credentialFields: [ident("customerCode"), secret("apiKey")],
    services: [express("dtdc_priority", "DTDC Priority", 2, 4, 95), surface("dtdc_ground", "DTDC Ground Cargo", 4, 8, 58)],
    volumetric: METRIC, awbPrefix: "DT",
  },
  shipengine: {
    id: "shipengine", name: "ShipEngine", regions: AGGREGATOR, profiles: BOTH, accountRefField: null,
    credentialFields: [secret("apiKey")],
    services: [express("se_standard", "ShipEngine Standard", 2, 5, 90), express("se_expedited", "ShipEngine Expedited", 1, 2, 150), surface("se_ltl", "ShipEngine LTL", 4, 8, 65)],
    volumetric: IMPERIAL, awbPrefix: "SE",
  },
  easypost: {
    id: "easypost", name: "EasyPost", regions: AGGREGATOR, profiles: ["b2c_express"], accountRefField: null,
    credentialFields: [secret("apiKey")],
    services: [express("ep_ground", "EasyPost Ground", 3, 5, 85), express("ep_priority", "EasyPost Priority", 1, 3, 130)],
    volumetric: IMPERIAL, awbPrefix: "EP",
  },
  shippo: {
    id: "shippo", name: "Shippo", regions: AGGREGATOR, profiles: ["b2c_express"], accountRefField: null,
    credentialFields: [secret("apiToken")],
    services: [express("sp_economy", "Shippo Economy", 4, 7, 75), express("sp_priority", "Shippo Priority", 2, 3, 120)],
    volumetric: IMPERIAL, awbPrefix: "SP",
  },
  dhl: {
    id: "dhl", name: "DHL", regions: ALL, profiles: BOTH, accountRefField: "accountNumber",
    credentialFields: [ident("accountNumber"), secret("apiKey"), secret("apiSecret")],
    services: [express("dhl_express", "DHL Express Worldwide", 1, 3, 180), surface("dhl_freight", "DHL Freight", 4, 9, 90)],
    volumetric: METRIC, awbPrefix: "DH",
  },
  fedex: {
    id: "fedex", name: "FedEx", regions: ALL, profiles: BOTH, accountRefField: "accountNumber",
    credentialFields: [ident("accountNumber"), secret("clientId"), secret("clientSecret")],
    services: [express("fdx_priority", "FedEx Priority", 1, 3, 170), express("fdx_economy", "FedEx Economy", 3, 6, 115), surface("fdx_freight", "FedEx Freight", 4, 8, 88)],
    volumetric: IMPERIAL, awbPrefix: "FX",
  },
  ups: {
    id: "ups", name: "UPS", regions: ALL, profiles: BOTH, accountRefField: "accountNumber",
    credentialFields: [ident("accountNumber"), secret("clientId"), secret("clientSecret")],
    services: [express("ups_saver", "UPS Express Saver", 1, 3, 168), express("ups_ground", "UPS Standard", 3, 6, 100), surface("ups_freight", "UPS Freight LTL", 4, 8, 86)],
    volumetric: IMPERIAL, awbPrefix: "UP",
  },
  usps: {
    id: "usps", name: "USPS", regions: ["US"], profiles: ["b2c_express"], accountRefField: null,
    credentialFields: [secret("clientId"), secret("clientSecret")],
    services: [express("usps_ground", "USPS Ground Advantage", 2, 5, 70), express("usps_priority", "USPS Priority Mail", 1, 3, 105)],
    volumetric: { divisor: "166", unit: "in3_per_lb" }, awbPrefix: "US",
  },
  aramex: {
    id: "aramex", name: "Aramex", regions: ["IN", "AE", "GLOBAL"], profiles: BOTH, accountRefField: "accountNumber",
    credentialFields: [ident("accountNumber"), ident("userName"), secret("password"), secret("accountPin")],
    services: [express("arx_domestic", "Aramex Domestic", 1, 3, 95), express("arx_priority", "Aramex Priority Parcel Express", 2, 5, 155), surface("arx_road", "Aramex Road Freight", 4, 9, 80)],
    volumetric: METRIC, awbPrefix: "AX",
  },
  royal_mail: {
    id: "royal_mail", name: "Royal Mail", regions: ["UK"], profiles: ["b2c_express"], accountRefField: null,
    credentialFields: [secret("apiKey")],
    services: [express("rm_tracked48", "Royal Mail Tracked 48", 2, 3, 72), express("rm_tracked24", "Royal Mail Tracked 24", 1, 2, 98)],
    volumetric: METRIC, awbPrefix: "RM",
  },
  dpd: {
    id: "dpd", name: "DPD", regions: ["UK", "EU"], profiles: BOTH, accountRefField: "accountNumber",
    credentialFields: [ident("accountNumber"), secret("apiKey")],
    services: [express("dpd_classic", "DPD Classic", 1, 4, 92), surface("dpd_pallet", "DPD Pallet", 3, 7, 70)],
    volumetric: METRIC, awbPrefix: "DP",
  },
  manual_transport: {
    id: "manual_transport", name: "Local transport", regions: ALL, profiles: BOTH, accountRefField: null,
    credentialFields: [], services: [], volumetric: METRIC, awbPrefix: "MT",
  },
};

export function couriersForRegion(region: CourierRegion): CourierDef[] {
  return Object.values(COURIERS).filter((c) => c.regions.includes(region));
}

export function isCourierProvider(value: unknown): value is CourierProviderId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(COURIERS, value);
}
