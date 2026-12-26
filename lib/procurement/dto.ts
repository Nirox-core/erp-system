/**
 * Procurement DTOs. `Receiving*` types are the only purchase order shapes warehouse staff can get:
 * they have no price, cost, currency or total field at all (app.po_receiving_* never selects them).
 */
import type { AgingTotals } from "./costing.ts";
import type { PurchaseOrderStatus, SupplierReturnReason, SupplierReturnStatus } from "./schemas.ts";

export type Page<T> = { rows: T[]; totalRows: number; page: number; pageSize: number };

export type SupplierContact = { name: string | null; email: string | null; phone: string | null; address: string | null };
export type SupplierListItem = {
  id: string;
  name: string;
  currency: string;
  contact: SupplierContact;
  taxId: string | null;
  paymentTermsDays: number;
  leadTimeDays: number;
  productCount: number;
  openPurchaseOrders: number;
  updatedAt: string;
};
export type SupplierProductDto = {
  productId: string;
  sku: string;
  name: string;
  supplierSku: string | null;
  defaultPrice: string | null;
  leadTimeDays: number | null;
  isPreferred: boolean;
};
export type SupplierDetail = SupplierListItem & { notes: string | null; products: SupplierProductDto[] };

export type PurchaseOrderListItem = {
  id: string;
  poNumber: string;
  status: PurchaseOrderStatus;
  supplierId: string;
  supplierName: string;
  warehouseCode: string | null;
  currency: string;
  total: string;
  balanceDue: string;
  expectedAt: string | null;
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
};
export type PurchaseOrderLineDto = {
  id: string;
  lineNo: number;
  productId: string;
  sku: string;
  name: string;
  supplierSku: string | null;
  quantityOrdered: string;
  quantityReceived: string;
  unitPrice: string;
  taxRate: string;
  lineSubtotal: string;
  taxAmount: string;
  lineTotal: string;
  landedUnitCostBase: string;
};
export type PurchaseReceiptDto = {
  id: string;
  receiptNumber: string;
  receivedAt: string;
  reference: string | null;
  notes: string | null;
  lines: { productId: string; quantity: string; landedUnitCostBase: string; previousCost: string | null; newCost: string }[];
};
export type SupplierPaymentDto = {
  id: string;
  amount: string;
  currency: string;
  exchangeRate: string;
  baseAmount: string;
  method: string;
  reference: string | null;
  notes: string | null;
  paidAt: string;
  voidedAt: string | null;
  voidReason: string | null;
};
export type PurchaseOrderDetail = PurchaseOrderListItem & {
  warehouseId: string | null;
  baseCurrency: string | null;
  exchangeRate: string | null;
  subtotal: string;
  taxTotal: string;
  shippingTotal: string;
  baseTotal: string | null;
  receivedTotal: string;
  amountPaid: string;
  /** Debit notes applied to this order; balanceDue is already lower by it. */
  amountDebited: string;
  notes: string | null;
  cancelReason: string | null;
  lines: PurchaseOrderLineDto[];
  receipts: PurchaseReceiptDto[];
  payments: SupplierPaymentDto[];
};

export type ReceivingListItem = {
  id: string;
  poNumber: string;
  status: PurchaseOrderStatus;
  supplierName: string;
  warehouseId: string | null;
  warehouseCode: string | null;
  expectedAt: string | null;
  lineCount: number;
  unitsOrdered: string;
  unitsReceived: string;
};
export type ReceivingDetail = {
  id: string;
  poNumber: string;
  status: PurchaseOrderStatus;
  supplierName: string;
  warehouseId: string | null;
  warehouseCode: string | null;
  expectedAt: string | null;
  lines: {
    itemId: string;
    lineNo: number;
    productId: string;
    sku: string;
    name: string;
    barcode: string | null;
    /** The line needs batch numbers and expiry dates (goodsReceiptSchema lines[].batches). */
    trackExpiry: boolean;
    supplierSku: string | null;
    quantityOrdered: string;
    quantityReceived: string;
    remaining: string;
  }[];
  receipts: {
    id: string;
    receiptNumber: string;
    receivedAt: string;
    reference: string | null;
    notes: string | null;
    warehouseId: string;
    lines: { itemId: string; sku: string; quantity: string; receivedTotal: string; remaining: string }[];
  }[];
};
export type GoodsReceiptResult = {
  receiptId: string;
  receiptNumber: string;
  purchaseOrderId: string;
  poNumber: string;
  warehouseId: string;
  status: PurchaseOrderStatus;
  lines: { itemId: string; sku: string; quantity: string; receivedTotal: string; remaining: string }[];
  replayed: boolean;
};

/** Ageing per document currency; open balances in different currencies are never added together. */
export type AgingSummary = { currency: string; documents: number; totals: AgingTotals };
export type PayableRow = {
  purchaseOrderId: string;
  poNumber: string;
  supplierId: string;
  supplierName: string;
  status: PurchaseOrderStatus;
  currency: string;
  balanceDue: string;
  baseBalanceDue: string | null;
  dueDate: string | null;
  daysOverdue: number;
};
/** Issued debit notes that no open purchase order could take: money the supplier owes. */
export type SupplierCreditRow = { supplierId: string; supplierName: string; currency: string; documents: number; credit: string };
export type PayablesReport = {
  baseCurrency: string | null;
  /** Open purchase order balances, after the debit notes applied to them. */
  baseTotal: string;
  /** Supplier credit at each debit note's locked rate. */
  baseCreditTotal: string;
  /** baseTotal less baseCreditTotal; negative when suppliers owe more than is owed to them. */
  baseNetTotal: string;
  summary: AgingSummary[];
  supplierCredits: SupplierCreditRow[];
  page: Page<PayableRow>;
};

export type SupplierReturnListItem = {
  id: string;
  /** null until issued. */
  debitNoteNumber: string | null;
  status: SupplierReturnStatus;
  supplierId: string;
  supplierName: string;
  purchaseOrderId: string | null;
  poNumber: string | null;
  warehouseId: string;
  warehouseCode: string | null;
  reason: SupplierReturnReason;
  currency: string;
  grandTotal: string;
  /** Part that lowered the purchase order, and the rest the supplier owes. "0.0000" until issued. */
  appliedAmount: string;
  creditAmount: string;
  issuedAt: string | null;
  createdAt: string;
  updatedAt: string;
};
export type SupplierReturnLineDto = {
  id: string;
  lineNo: number;
  productId: string;
  batchId: string | null;
  sku: string;
  name: string;
  hsnSac: string | null;
  uom: string;
  batchNumber: string | null;
  expiryDate: string | null;
  sourceBucket: "available" | "damaged";
  quantity: string;
  unitCost: string;
  taxRate: string;
  lineSubtotal: string;
  taxAmount: string;
  lineTotal: string;
};
export type SupplierReturnDetail = SupplierReturnListItem & {
  baseCurrency: string;
  exchangeRate: string;
  subtotal: string;
  taxTotal: string;
  baseGrandTotal: string;
  notes: string | null;
  cancelledAt: string | null;
  lines: SupplierReturnLineDto[];
};
export type SupplierReturnCreateResult = { supplierReturnId: string; status: SupplierReturnStatus; grandTotal: string; currency: string; lines: number; replayed: boolean };
export type SupplierReturnIssueResult = {
  supplierReturnId: string;
  debitNoteNumber: string;
  status: SupplierReturnStatus;
  grandTotal: string;
  currency: string;
  appliedAmount: string;
  creditAmount: string;
  purchaseOrderId: string | null;
  replayed: boolean;
};
export type ReceivableRow = {
  invoiceId: string;
  invoiceNumber: string;
  b2bAccountId: string;
  accountName: string;
  currency: string;
  balanceDue: string;
  dueDate: string | null;
  daysOverdue: number;
};
export type ReceivablesReport = { summary: AgingSummary[]; page: Page<ReceivableRow> };

export type InventoryValuation = {
  currency: string;
  units: string;
  wacValue: string;
  fifoValue: string;
  /** SKUs on hand without a cost: valued at zero until one is set. */
  uncostedSkus: number;
  totalRows: number;
  rows: { productId: string; sku: string; name: string; onHand: string; damaged: string; unitCost: string | null; wacValue: string; fifoValue: string }[];
};
