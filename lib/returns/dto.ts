import type { ClaimStatus, RefundMethod, ReturnResolution, ReturnSource, ReturnStatus } from "./schemas.ts";

export type { Page } from "../procurement/dto.ts";

export type ReturnListItem = {
  id: string;
  returnNumber: string;
  orderId: string;
  /** ERP number, else the channel's. null only for an order the reader may no longer open. */
  orderRef: string | null;
  channel: string | null;
  customerName: string | null;
  source: ReturnSource;
  status: ReturnStatus;
  resolution: ReturnResolution | null;
  reason: string;
  unitsRequested: string;
  unitsReceived: string;
  createdAt: string;
  updatedAt: string;
};

export type ReturnItemDto = {
  id: string;
  orderItemId: string;
  /** What physically comes back: the combo's product for a combo line. */
  productId: string | null;
  sku: string | null;
  name: string;
  /** Combo lines: the combo this product was sold in. */
  comboSku: string | null;
  comboName: string | null;
  trackExpiry: boolean;
  requestedQty: string;
  receivedGoodQty: string;
  receivedDamagedQty: string;
  remainingQty: string;
  batchNumber: string | null;
  expiryDate: string | null;
};

export type RefundDto = {
  id: string;
  invoiceId: string;
  creditNoteId: string | null;
  method: RefundMethod;
  amount: string;
  currency: string;
  reference: string | null;
  createdAt: string;
};

export type ClaimDto = {
  id: string;
  returnRequestId: string;
  returnNumber: string;
  orderId: string;
  orderRef: string | null;
  channel: string;
  status: ClaimStatus;
  claimReference: string | null;
  currency: string;
  claimedAmount: string;
  reimbursedAmount: string | null;
  evidenceNotes: string | null;
  submittedAt: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

/** What "refund" would do right now: credit note amount and how much of it the buyer already paid. null = no ERP invoice. */
export type RefundQuote = { invoiceId: string; invoiceNumber: string; currency: string; creditAmount: string; refundDue: string } | null;

export type ReturnMoney = {
  currency: string;
  /** Per return line, keyed by ReturnItemDto.id. */
  unitRefundAmounts: Record<string, string>;
  /** Managers and viewers only; null for a sales rep. */
  quote: RefundQuote;
  creditNote: { id: string; creditNumber: string; amount: string } | null;
  refunds: RefundDto[];
  claim: ClaimDto | null;
};

export type ReturnDetail = ReturnListItem & {
  warehouseId: string;
  warehouseCode: string | null;
  notes: string | null;
  decisionReason: string | null;
  resolvedAt: string | null;
  replacementOrderId: string | null;
  replacementOrderNumber: string | null;
  items: ReturnItemDto[];
  /** null for warehouse staff: the page has no amount to show, and none is sent. */
  money: ReturnMoney | null;
};

export type ReturnCreateResult = { returnRequestId: string; returnNumber: string; orderId: string; status: ReturnStatus; units: string; replayed: boolean };
/** Quantities only: this is what warehouse staff get back. */
export type ReturnReceiveResult = {
  returnRequestId: string;
  returnNumber: string;
  orderId: string;
  status: ReturnStatus;
  remaining: string;
  good: string;
  damaged: string;
  /** Units graded good that went to damaged because their batch has expired. */
  expiredMoved: string;
  updatedAt: string;
  replayed: boolean;
};
export type RefundResult = {
  refundId: string;
  invoiceId: string;
  invoiceNumber: string;
  amount: string;
  currency: string;
  method: RefundMethod;
  stillOwed: string;
  replayed: boolean;
};
export type ReturnResolveResult = {
  returnRequestId: string;
  returnNumber: string;
  orderId: string;
  resolution: ReturnResolution;
  status: ReturnStatus;
  updatedAt: string;
  creditNoteId?: string;
  creditNumber?: string;
  creditAmount?: string;
  currency?: string;
  refund?: Omit<RefundResult, "replayed"> | null;
  replacementOrderId?: string;
  replacementOrderNumber?: string;
  claimId?: string;
  claimStatus?: ClaimStatus;
  claimedAmount?: string;
  replayed: boolean;
};
export type ReturnCloseResult = { returnRequestId: string; returnNumber: string; oldStatus: ReturnStatus; status: ReturnStatus; replayed: boolean };
export type ClaimUpdateResult = {
  claimId: string;
  returnRequestId: string;
  oldStatus: ClaimStatus;
  status: ClaimStatus;
  claimedAmount: string;
  reimbursedAmount: string | null;
  currency: string;
  updatedAt: string;
  replayed: boolean;
};

/** An order line that can come back, for the "new return" form. Quantities only. */
export type ReturnableLine = {
  orderItemId: string;
  componentProductId: string | null;
  sku: string | null;
  name: string;
  comboName: string | null;
  returnableQty: string;
};
