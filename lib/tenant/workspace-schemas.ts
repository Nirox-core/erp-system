/** Settings > Team and Settings > Branding (client-safe: the forms and the server actions use the same rules). */
import { z } from "zod";

import { TENANT_ROLES } from "@/types";

export const tenantRoleSchema = z.enum(TENANT_ROLES);

export const inviteSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: tenantRoleSchema,
});

export const brandingSchema = z.object({
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  quoteFooter: z.string().trim().max(1000),
  removeLogo: z.boolean(),
});
