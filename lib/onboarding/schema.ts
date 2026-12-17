import { z } from "zod";

/** Region presets: the wizard pre-fills from these; every field stays editable. */
export const COUNTRY_PRESETS = {
  IN: { currency: "INR", timezone: "Asia/Kolkata", weight: "kg", dimension: "cm", tax: "IN_GST" },
  US: { currency: "USD", timezone: "America/New_York", weight: "lb", dimension: "in", tax: "US_SALES_TAX" },
  GB: { currency: "GBP", timezone: "Europe/London", weight: "kg", dimension: "cm", tax: "UK_VAT" },
  AE: { currency: "AED", timezone: "Asia/Dubai", weight: "kg", dimension: "cm", tax: "AE_VAT" },
  SA: { currency: "SAR", timezone: "Asia/Riyadh", weight: "kg", dimension: "cm", tax: "GCC_VAT" },
  DE: { currency: "EUR", timezone: "Europe/Berlin", weight: "kg", dimension: "cm", tax: "EU_VAT" },
  FR: { currency: "EUR", timezone: "Europe/Paris", weight: "kg", dimension: "cm", tax: "EU_VAT" },
  NL: { currency: "EUR", timezone: "Europe/Amsterdam", weight: "kg", dimension: "cm", tax: "EU_VAT" },
  IE: { currency: "EUR", timezone: "Europe/Dublin", weight: "kg", dimension: "cm", tax: "EU_VAT" },
  CA: { currency: "CAD", timezone: "America/Toronto", weight: "kg", dimension: "cm", tax: "CA_SALES_TAX" },
  AU: { currency: "AUD", timezone: "Australia/Sydney", weight: "kg", dimension: "cm", tax: "CUSTOM" },
  SG: { currency: "SGD", timezone: "Asia/Singapore", weight: "kg", dimension: "cm", tax: "CUSTOM" },
} as const;

export type CountryCode = keyof typeof COUNTRY_PRESETS;
export const COUNTRY_CODES = Object.keys(COUNTRY_PRESETS) as [CountryCode, ...CountryCode[]];

export const CURRENCIES = ["INR", "USD", "GBP", "EUR", "AED", "SAR", "CAD", "AUD", "SGD"] as const;

export const TIMEZONES = [
  "Asia/Kolkata",
  "Asia/Dubai",
  "Asia/Riyadh",
  "Asia/Singapore",
  "Europe/London",
  "Europe/Dublin",
  "Europe/Berlin",
  "Europe/Paris",
  "Europe/Amsterdam",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "America/Toronto",
  "Australia/Sydney",
  "UTC",
] as const;

export const TAX_REGIMES = [
  "IN_GST",
  "UK_VAT",
  "EU_VAT",
  "AE_VAT",
  "GCC_VAT",
  "US_SALES_TAX",
  "CA_SALES_TAX",
  "CUSTOM",
  "NONE",
] as const;

const optionalText = (max: number) => z.string().trim().max(max).optional().or(z.literal(""));

export const onboardingSchema = z.object({
  idempotencyKey: z.string().uuid(),
  // Step 1 — business profile & country
  businessName: z.string().trim().min(2).max(120),
  legalName: optionalText(200),
  countryCode: z.enum(COUNTRY_CODES),
  // Step 2 — tax profile, currency, units
  baseCurrency: z.enum(CURRENCIES),
  timezone: z.enum(TIMEZONES),
  weightUnit: z.enum(["kg", "lb"]),
  dimensionUnit: z.enum(["cm", "in"]),
  taxRegime: z.enum(TAX_REGIMES),
  taxProfileName: optionalText(80),
  taxId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9 -]{2,32}$/)
    .optional()
    .or(z.literal("")),
  pricesIncludeTax: z.boolean(),
  // Step 3 — first warehouse / store
  locationType: z.enum(["warehouse", "store"]),
  locationCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9-]{1,19}$/),
  locationName: z.string().trim().min(2).max(80),
  locationCity: optionalText(100),
  locationPostalCode: optionalText(20),
  // Step 4 — connect a channel or Sandbox Mode (live connectors arrive in Phase 4)
  channelMode: z.enum(["sandbox", "skip"]),
});

export type OnboardingInput = z.input<typeof onboardingSchema>;

/** Field groups validated per wizard step on the client (the server validates everything). */
export const STEP_FIELDS = [
  ["businessName", "legalName", "countryCode"],
  ["baseCurrency", "timezone", "weightUnit", "dimensionUnit", "taxRegime", "taxProfileName", "taxId", "pricesIncludeTax"],
  ["locationType", "locationCode", "locationName", "locationCity", "locationPostalCode"],
  ["channelMode"],
] as const satisfies readonly (readonly (keyof OnboardingInput)[])[];
