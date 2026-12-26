/** E-way bill form (pure, node-testable): DTO <-> input values, and where each issue of the JSON download belongs. */
import { isoToZonedInput, zonedToIso } from "../crm/end-of-day.ts";
import type { EwayBillDetailsDto } from "../orders/dto.ts";
import type { EwayIssue, EwayIssueCode, TransportMode, VehicleType } from "./eway-bill.ts";

export const EWAY_FORM_FIELDS = [
  "transportMode",
  "distanceKm",
  "vehicleNumber",
  "vehicleType",
  "transporterId",
  "transporterName",
  "transporterDocNo",
  "transporterDocDate",
  "ewayBillNo",
  "ewayBillGeneratedAt",
] as const;
export type EwayFormField = (typeof EWAY_FORM_FIELDS)[number];
export type EwayFormValues = Record<EwayFormField, string>;

export function ewayFormValues(d: EwayBillDetailsDto, timeZone: string): EwayFormValues {
  return {
    transportMode: d.transportMode ?? "",
    distanceKm: d.distanceKm === null ? "" : String(d.distanceKm),
    vehicleNumber: d.vehicleNumber ?? "",
    vehicleType: d.vehicleType ?? "",
    transporterId: d.transporterId ?? "",
    transporterName: d.transporterName ?? "",
    transporterDocNo: d.transporterDocNo ?? "",
    transporterDocDate: d.transporterDocDate ?? "",
    ewayBillNo: d.ewayBillNo ?? "",
    ewayBillGeneratedAt: isoToZonedInput(d.ewayBillGeneratedAt, timeZone),
  };
}

/** Every field, always: one left empty is sent as null and cleared. */
export function ewayFormPayload(invoiceId: string, v: EwayFormValues, saved: EwayBillDetailsDto, timeZone: string) {
  const text = (value: string) => value.trim() || null;
  const sameNumber = v.ewayBillNo.replace(/[\s-]+/g, "") === (saved.ewayBillNo ?? "");
  const dateUntouched = v.ewayBillGeneratedAt === isoToZonedInput(saved.ewayBillGeneratedAt, timeZone);
  return {
    invoiceId,
    transportMode: (v.transportMode || null) as TransportMode | null,
    distanceKm: text(v.distanceKm),
    vehicleNumber: text(v.vehicleNumber),
    vehicleType: (v.vehicleType || null) as VehicleType | null,
    transporterId: text(v.transporterId),
    transporterName: text(v.transporterName),
    transporterDocNo: text(v.transporterDocNo),
    transporterDocDate: text(v.transporterDocDate),
    ewayBillNo: text(v.ewayBillNo),
    // The input has no seconds, so an untouched date goes back exactly as stored. It belongs to its number: a new number starts a new date.
    ewayBillGeneratedAt: dateUntouched
      ? sameNumber
        ? saved.ewayBillGeneratedAt
        : null
      : v.ewayBillGeneratedAt
        ? zonedToIso(v.ewayBillGeneratedAt, timeZone)
        : null,
  };
}

const ISSUE_FIELD: Record<string, EwayFormField> = {
  "transport.mode": "transportMode",
  "transport.distanceKm": "distanceKm",
  "transport.vehicleNumber": "vehicleNumber",
  "transport.transporterId": "transporterId",
  "transport.docNo": "transporterDocNo",
  "transport.docDate": "transporterDocDate",
};

/** Parts of the issued document that this form cannot change. */
export const EWAY_DOCUMENT_FIELDS = [
  "docNo",
  "seller_gstin",
  "seller_name",
  "seller_state",
  "buyer_name",
  "buyer_gstin",
  "buyer_state",
  "dispatch_address",
  "dispatch_place",
  "dispatch_state",
  "dispatch_pin",
  "shipTo_address",
  "shipTo_place",
  "shipTo_state",
  "shipTo_pin",
  "lines",
  "line_hsnSac",
  "other",
] as const;
export type EwayDocumentField = (typeof EWAY_DOCUMENT_FIELDS)[number];
export type EwayDocumentIssue = { field: EwayDocumentField; row: number | null; code: EwayIssueCode };

export function splitEwayIssues(issues: readonly EwayIssue[]): { form: Partial<Record<EwayFormField, EwayIssueCode>>; document: EwayDocumentIssue[] } {
  const form: Partial<Record<EwayFormField, EwayIssueCode>> = {};
  const document: EwayDocumentIssue[] = [];
  for (const { field, code } of issues) {
    const input = ISSUE_FIELD[field];
    const line = /^lines\.(\d+)\.hsnSac$/.exec(field);
    if (input) form[input] ??= code;
    else if (line) document.push({ field: "line_hsnSac", row: Number(line[1]) + 1, code });
    else document.push({ field: EWAY_DOCUMENT_FIELDS.find((f) => f === field.replace(".", "_")) ?? "other", row: null, code });
  }
  return { form, document };
}
