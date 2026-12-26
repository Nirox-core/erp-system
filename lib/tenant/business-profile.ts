/**
 * Business & tax profile and "my profile" schemas (client-safe; the server re-validates).
 * Country and tax regime are not editable here: they come from the stored tenant / default tax
 * profile, and the tax registration fields are checked against that regime on the server.
 */
import { z } from "zod";

import { UPI_ID_PATTERN } from "../invoices/upi-qr.ts";
import { CURRENCIES, TIMEZONES } from "../onboarding/schema.ts";

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((v) => !CONTROL_CHARS.test(v), "control_characters");

/** Optional text: "" / undefined / null -> null. */
const optionalText = (max: number) =>
  z.preprocess((v) => (v === undefined || v === null ? "" : v), text(max)).transform((v) => (v === "" ? null : v));

const optionalPattern = (pattern: RegExp, code: string, max = 64) =>
  z
    .preprocess((v) => (v === undefined || v === null ? "" : v), z.string().trim().max(max))
    .transform((v) => (v === "" ? null : v))
    .refine((v) => v === null || pattern.test(v), code);

export const registeredAddressSchema = z.object({
  line1: optionalText(200),
  line2: optionalText(200),
  city: optionalText(100),
  region: optionalText(100),
  postalCode: optionalPattern(/^[A-Za-z0-9][A-Za-z0-9 -]{1,11}$/, "invalid_postal_code", 20),
});

export const businessProfileUpdateSchema = z.object({
  /** tenants.updated_at the form loaded (stale tab -> `stale`). */
  expectedUpdatedAt: z.string().datetime({ offset: true }),
  /** Default tax profile updated_at the form loaded; null when the workspace has none. */
  expectedTaxProfileUpdatedAt: z.string().datetime({ offset: true }).nullable(),
  /** Trade / display name (shown in the app shell and documents). */
  name: text(120).pipe(z.string().min(2)),
  legalName: optionalText(200),
  supportEmail: optionalPattern(/^[^@\s]{1,64}@[^@\s]{1,190}$/, "invalid_email", 254),
  supportPhone: optionalPattern(/^[0-9+() -]{3,24}$/, "invalid_phone", 24),
  address: registeredAddressSchema,
  timezone: z.enum(TIMEZONES),
  weightUnit: z.enum(["kg", "lb"]),
  dimensionUnit: z.enum(["cm", "in"]),
  /** Printed on invoices (snapshotted at issue; issued invoices keep the old text). */
  invoiceFooter: optionalText(1000),
  /** Shown as a payment code on unpaid INR invoices. "" clears the value; leaving the field out keeps it. */
  upiId: optionalPattern(UPI_ID_PATTERN, "invalid_upi_id", 321).optional(),
  upiPayeeName: optionalPattern(/^[^\p{C}]{1,99}$/u, "control_characters", 99).optional(),
  /** Changeable only until the first order / invoice / quotation exists (server + DB enforced). */
  baseCurrency: z.enum(CURRENCIES),
  tax: z.object({
    taxId: optionalText(40),
    homeRegion: optionalText(10),
    eori: optionalText(40),
  }),
});

export type BusinessProfileUpdateInput = z.input<typeof businessProfileUpdateSchema>;

export const myProfileUpdateSchema = z.object({
  fullName: text(120).pipe(z.string().min(1)),
});

export type MyProfileUpdateInput = z.input<typeof myProfileUpdateSchema>;
