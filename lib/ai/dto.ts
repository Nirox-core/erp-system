import type { AiAllowlistedView, AiProviderId } from "../../adapters/ai/types.ts";
import type { AppErrorCode } from "../db/errors.ts";
import type { BillExtraction, AiChart, ListingDraftOutput } from "./contracts.ts";
import type { MatchedBillLine } from "./bill-match.ts";
import type { DigestSummary } from "./digest-text.ts";
import type { ForecastItem, ForecastTotals } from "./forecast-core.ts";
import type { AiTierStatus } from "./provider.ts";
import type { AiResult } from "./result.ts";
import type { DigestKind, ListingMarketplace } from "./schemas.ts";

/** `sandbox: true` means simulated output: always show it. */
export type AiSource = { provider: AiProviderId | null; model: string | null; sandbox: boolean };
/** Wording is optional; the figures are not. Why the AI text is missing, when it is. */
export type AiTextIssue = { error: AppErrorCode; detail: string | null } | null;

export type CopilotMessageDto = AiSource & {
  id: string; role: "user" | "assistant"; content: string; createdAt: string; title: string | null; sql: string | null; views: AiAllowlistedView[];
  result: AiResult | null; chart: AiChart | null;
  /** "computed": the text was built from the rows because the model's own text was missing or stated an unknown number. */
  answerSource: "model" | "computed" | null;
};
export type CopilotAnswer = { conversationId: string; message: CopilotMessageDto; creditsRemaining: number | null; replayed: boolean };
export type ConversationListItem = { id: string; title: string; messageCount: number; lastMessageAt: string };
export type ConversationDetail = ConversationListItem & { messages: CopilotMessageDto[] };

export type DigestDto = AiSource & {
  id: string; kind: DigestKind; digestDate: string; updatedAt: string; summary: DigestSummary; findingsCount: number;
  /** The scheduled check itself failed: say so, never "nothing found". */
  failed: boolean;
  /** AI wording when source = "ai", otherwise computed from the findings. */
  narrative: string; source: "deterministic" | "ai";
};
export type DigestResult = { digest: DigestDto; cached: boolean; textIssue: AiTextIssue };

export type ForecastRunListItem = AiSource & {
  id: string; createdAt: string; horizonDays: number; skuCount: number; narrative: string | null; createdBy: string | null; draftPurchaseOrderIds: string[]; totals: ForecastTotals;
};
export type ForecastRunDto = ForecastRunListItem & { asOf: string; baseCurrency: string; safetyDays: number; items: ForecastItem[] };
export type ForecastResult = { run: ForecastRunDto; textIssue: AiTextIssue };
export type ForecastDraftPoResult = { purchaseOrderId: string; poNumber: string; total: string; currency: string; status: "draft" | string; replayed: boolean };

export type ListingDraftDto = AiSource & Omit<ListingDraftOutput, "attributes"> & {
  productId: string; marketplace: ListingMarketplace; connectorId: string;
  attributes: { key: string; value: string; required: boolean; needsReview: boolean }[];
  /** Pre-flight result for this draft; code is the key of marketplace.issues.<code>. */
  issues: { code: string; field: string | null; message: string }[];
};

export const BILL_WARNINGS = ["supplier_unmatched", "currency_assumed", "supplier_currency_mismatch", "totals_mismatch", "unmatched_lines", "price_increase"] as const;
export type BillWarning = (typeof BILL_WARNINGS)[number];
export type BillDraftDto = AiSource & {
  extraction: Omit<BillExtraction, "isBill" | "lines">;
  supplier: { id: string; name: string; currency: string } | null;
  currency: string;
  lines: MatchedBillLine[]; linesTotal: string; warnings: BillWarning[];
  /** Prefill for savePurchaseOrderAction: add warehouseId and idempotencyKey. Null until a supplier and one line match. */
  purchaseOrderDraft: { supplierId: string; currency: string; notes: string | null; lines: { productId: string; supplierSku: string | null; quantity: string; unitPrice: string; taxRate: string }[] } | null;
  /** Prefill for receiving against the open order that covers most lines. */
  receivingDraft: { purchaseOrderId: string; poNumber: string; reference: string | null; lines: { itemId: string; productId: string; quantity: string; outstanding: string }[] } | null;
};

export type AiCreditStatus = { periodStart: string; periodEnd: string; planLimit: number | null; monthlyLimit: number | null; bonus: number; used: number; remaining: number | null; unlimited: boolean };
export type AiUsageOverview = {
  balance: AiCreditStatus; days: number;
  byFeature: { feature: string; requests: number; credits: number; refunded: number }[];
  byDay: { day: string; requests: number; credits: number }[];
  recent: { id: string; feature: string; status: "reserved" | "settled" | "refunded"; creditsUsed: number; provider: string | null; model: string | null; sandbox: boolean; errorCode: string | null; createdAt: string; userName: string | null }[];
};
export type AiStatus = { enabled: boolean; sandboxMode: boolean; views: AiAllowlistedView[]; credits: AiCreditStatus | null; creditsIssue: AiTextIssue; routing: AiTierStatus[]; costs: Record<string, number> };
