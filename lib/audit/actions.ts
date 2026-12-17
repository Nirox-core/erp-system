/** Allowlisted audit action catalog. High-volume domain rows stay in their own tables. */
export const AUDIT_ACTIONS = {
  authLogin: "auth.login",
  authLogout: "auth.logout",
  authLoginFailed: "auth.login_failed",
  workspaceSwitched: "workspace.switched",
  memberInvited: "member.invited",
  memberRoleChanged: "member.role_changed",
  memberRemoved: "member.removed",
  settingsUpdated: "settings.updated",
  taxProfileUpdated: "tax_profile.updated",
  billingPlanChanged: "billing.plan_changed",
  billingSubscriptionUpdated: "billing.subscription_updated",
  catalogProductUpdated: "catalog.product_updated",
  stockAdjusted: "stock.adjusted",
  marketplaceCredentialUpdated: "marketplace.credential_updated",
  marketplaceListingPublished: "marketplace.listing_published",
  orderUpdated: "order.updated",
  posCheckout: "pos.checkout",
  invoiceVoided: "invoice.voided",
  invoiceCreditNote: "invoice.credit_note",
  crmLeadUpdated: "crm.lead_updated",
  quoteAccepted: "quote.accepted",
  quoteConverted: "quote.converted",
  quoteMarginOverride: "quote.margin_override",
  courierCredentialUpdated: "courier.credential_updated",
  shipmentUpdated: "shipment.updated",
  alertRuleUpdated: "alert.rule_updated",
  webhookReceived: "webhook.received",
  exportCsv: "export.csv",
  exportPdfZip: "export.pdf_zip",
  auditLogExported: "audit_log.exported",
  adminImpersonationStarted: "admin.impersonation_started",
  adminImpersonationEnded: "admin.impersonation_ended",
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];

export const AUDIT_ACTION_VALUES = Object.values(AUDIT_ACTIONS) as [
  AuditAction,
  ...AuditAction[],
];
