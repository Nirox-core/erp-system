import type { Page } from "../procurement/dto.ts";
import type { CsvFileError, CsvRowError } from "./csv-core.ts";
import type { CodRemittanceStatus } from "./freight-math.ts";
import type { COD_STATUSES, FREIGHT_RESOLUTIONS, FREIGHT_STATUSES, SETTLEMENT_STATUSES } from "./schemas.ts";
import type { SettlementLine, SettlementTotals } from "./settlement-math.ts";

export type { Page };
export type SettlementStatus = (typeof SETTLEMENT_STATUSES)[number];
export type SettlementFlag = "order_not_found" | "gross_mismatch" | "commission_mismatch" | "return_not_in_erp";

export type SettlementListItem = {
  id: string;
  channel: string;
  settlementRef: string;
  periodStart: string;
  periodEnd: string;
  currency: string;
  status: SettlementStatus;
  source: "sandbox" | "csv" | "manual";
  lineCount: number;
  flaggedCount: number;
  totals: SettlementTotals;
  reviewNote: string | null;
  createdAt: string;
  updatedAt: string;
};
export type SettlementLineDto = SettlementLine & {
  lineNo: number;
  orderId: string | null;
  netAmount: string;
  /** The order's total in the ERP, to compare with grossAmount. */
  erpGross: string | null;
  flags: SettlementFlag[];
};
export type SettlementDetail = SettlementListItem & { lines: Page<SettlementLineDto> };
export type SettlementImportResult = {
  settlementId: string;
  status: SettlementStatus;
  lineCount: number;
  flaggedCount: number;
  expectedPayout: string;
  actualPayout: string | null;
  payoutVariance: string | null;
  commissionVariance: string;
  replayed: boolean;
};

export type FreightRow = {
  id: string;
  shipmentId: string;
  orderId: string | null;
  orderNumber: string | null;
  awb: string | null;
  carrier: string | null;
  sandbox: boolean;
  status: (typeof FREIGHT_STATUSES)[number];
  currency: string | null;
  expectedAmount: string | null;
  billedAmount: string | null;
  /** billed - expected; positive = overcharged. */
  variance: string | null;
  quotedWeightKg: string | null;
  billedWeightKg: string | null;
  weightVarianceKg: string | null;
  billReference: string | null;
  billSource: "manual" | "csv" | "sandbox" | null;
  billedAt: string | null;
  codExpectedAmount: string;
  codRemittedAmount: string | null;
  codRemittanceStatus: CodRemittanceStatus;
  codRemittedAt: string | null;
  disputeReason: string | null;
  disputedAt: string | null;
  resolvedAt: string | null;
  resolution: "matched" | (typeof FREIGHT_RESOLUTIONS)[number] | null;
  resolutionNote: string | null;
  creditAmount: string | null;
  updatedAt: string;
};
export type FreightSummary = {
  open: number;
  disputed: number;
  byCurrency: { currency: string; expected: string; billed: string; overcharged: string; credited: string; codOutstanding: string }[];
};
export type FreightReport = { summary: FreightSummary; page: Page<FreightRow> };
export type FreightRecordResult = { updated: number; discrepancies: number; replayed: boolean };
export type CodFilter = (typeof COD_STATUSES)[number];

/** A refused CSV: nothing was written. `fileError` is about the file, `rowErrors` about single cells. */
export type CsvRejection = { ok: false; error: "invalid_input"; fileError: CsvFileError | "empty" | "unsupported_type" | null; detail: string | null; rowErrors: CsvRowError[] };

export type RiskSettings = {
  enabled: boolean;
  deadStockDays: number;
  overdueGraceDays: number;
  weightVariancePct: number;
  weightMinShipments: number;
  syncFailureThreshold: number;
  lastScanAt: string | null;
};
export type RiskScanResult = {
  raised: number;
  deadStockSkus: number;
  singleSupplierSkus: number;
  overdueAccounts: number;
  weightCarriers: number;
  failingConnections: number;
};
