/** Accounting export kinds (pure: shared by the form, the Zod schema, the route and node:test). */
export const ACCOUNTING_EXPORT_KINDS = [
  "gstr1_b2b", "gstr1_b2cl", "gstr1_b2cs", "gstr1_cdnr", "gstr1_cdnur", "gstr1_nil", "gstr1_hsn_b2b", "gstr1_hsn_b2c",
  "gstr1_docs", "register",
] as const;
export type ExportKind = (typeof ACCOUNTING_EXPORT_KINDS)[number];

/** Exports a workspace may use: GSTR-1 is the Indian GST return, so only workspaces in India get it. */
export function exportKindsFor(countryCode: string | null): readonly ExportKind[] {
  return countryCode?.trim().toUpperCase() === "IN" ? ACCOUNTING_EXPORT_KINDS : ["register"];
}
