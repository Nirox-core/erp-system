/** Security events: types shared by the workspace page and /admin. Client-safe. Mirrors app.security_event_category (033). */
export const SECURITY_EVENT_CATEGORIES = ["sign_in", "two_step", "password", "team", "keys", "support", "documents"] as const;
export type SecurityEventCategory = (typeof SECURITY_EVENT_CATEGORIES)[number];
export const SECURITY_EVENT_STATUSES = ["success", "denied", "failed"] as const;

export const SECURITY_EVENTS_PATH = "/settings/security-events";
/** Where each kind of security alert leads. Same as app.tg_audit_security_alert (034), which writes the in-app link. */
export const SECURITY_ALERT_LINKS = {
  sign_in: `${SECURITY_EVENTS_PATH}?category=sign_in`,
  access_change: `${SECURITY_EVENTS_PATH}?category=team`,
  key_change: `${SECURITY_EVENTS_PATH}?category=keys`,
} as const;

/** All optional: each kind of event has its own. */
export type SecurityEventDetails = {
  reason?: string;
  /** Where the limit was reached: sign_in, code, password, recovery_code. */
  step?: string;
  limitedBy?: "client" | "account";
  /** More attempts of the same kind that got no row of their own. */
  suppressedRepeats?: number;
  documentType?: string;
  reference?: string;
  oldRole?: string;
  newRole?: string;
  channel?: string;
};

export type SecurityEvent = {
  id: string;
  category: SecurityEventCategory;
  action: string;
  status: (typeof SECURITY_EVENT_STATUSES)[number];
  entityType: string;
  entityId: string | null;
  actorType: string;
  /** Who did it. Null for events before anyone was signed in. */
  actorEmail: string | null;
  /** Whom it is about: the account signed in to, the member changed or removed, the address invited. */
  accountEmail: string | null;
  ip: string | null;
  userAgent: string | null;
  details: SecurityEventDetails;
  createdAt: string;
};
export type PlatformSecurityEvent = SecurityEvent & { tenantId: string | null; tenantName: string | null };

/** Independent of the filters (except the workspace). Sign-in numbers count attempts, including those without their own row. */
export type SecuritySummary = {
  failedSignIns24h: number;
  failedSignIns7d: number;
  blockedSignIns24h: number;
  blockedSignIns7d: number;
  roleChanges7d: number;
  keyChanges7d: number;
  supportSessions7d: number;
};
