import "server-only";

import { z } from "zod";

/**
 * Server-only configuration. None of these are NEXT_PUBLIC_: the browser never talks to
 * Supabase directly (sign-in, data, and storage URLs are all brokered by the server).
 */
const authEnvSchema = z.object({
  SUPABASE_URL: z.string().url(),
  SUPABASE_PUBLISHABLE_KEY: z.string().min(20),
});

const storageEnvSchema = z.object({
  SUPABASE_URL: z.string().url(),
  SUPABASE_SECRET_KEY: z.string().min(20),
});

export type AuthEnv = z.infer<typeof authEnvSchema>;

export function getAuthEnv(): AuthEnv {
  return authEnvSchema.parse({
    SUPABASE_URL: process.env.SUPABASE_URL,
    // Legacy projects expose the same public key as SUPABASE_ANON_KEY.
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_ANON_KEY,
  });
}

/** Storage-only secret key: used for private-bucket uploads and signed URLs, never for data. */
export function getStorageEnv(): z.infer<typeof storageEnvSchema> {
  return storageEnvSchema.parse({
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY,
  });
}

export const isProduction = process.env.NODE_ENV === "production";
