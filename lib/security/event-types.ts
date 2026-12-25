/** Security events: types shared by the workspace page and /admin. Client-safe. Mirrors app.security_event_category (033). */
export const SECURITY_EVENT_CATEGORIES = ["sign_in", "two_step", "password", "team", "keys", "support", "documents"] as const;
export type SecurityEventCategory = (typeof SECURITY_EVENT_CATEGORIES)[number];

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
  status: "success" | "denied" | "failed";
  summary: string | null;
  entityType: string;
  entityId: string | null;
  actorType: string;
  /** Who did it. Null for events before anyone was signed in. */
  actorEmail: string | null;
  /** Whose account it was about, when nobody was signed in. */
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
