import "server-only";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { getStorageEnv } from "@/lib/env";

export const BRANDING_BUCKET = "tenant-branding";
const SIGNED_URL_TTL_SECONDS = 600;

let storageClient: SupabaseClient | null = null;

/**
 * Storage-only client. The secret key never leaves the server; every object path is built
 * from the verified session's tenant id by the caller (`{tenantId}/...`), never from input.
 */
function getStorage(): SupabaseClient {
  if (!storageClient) {
    const env = getStorageEnv();
    storageClient = createClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  }
  return storageClient;
}

function assertTenantPath(tenantId: string, path: string): void {
  if (!path.startsWith(`${tenantId}/`) || path.includes("..")) {
    throw new Error("Storage path is outside the tenant prefix");
  }
}

export async function uploadBrandingObject(
  tenantId: string,
  path: string,
  bytes: Uint8Array,
  contentType: string
): Promise<void> {
  assertTenantPath(tenantId, path);
  const { error } = await getStorage()
    .storage.from(BRANDING_BUCKET)
    .upload(path, bytes, { contentType, upsert: false, cacheControl: "300" });
  if (error) throw new Error(`Branding upload failed: ${error.message}`);
}

export async function removeBrandingObject(tenantId: string, path: string): Promise<void> {
  assertTenantPath(tenantId, path);
  const { error } = await getStorage().storage.from(BRANDING_BUCKET).remove([path]);
  if (error) throw new Error(`Branding cleanup failed: ${error.message}`);
}

/** Short-lived signed URL for a private branding object. Returns null when unavailable. */
export async function signBrandingUrl(tenantId: string, path: string | null): Promise<string | null> {
  if (!path) return null;
  assertTenantPath(tenantId, path);
  const { data, error } = await getStorage()
    .storage.from(BRANDING_BUCKET)
    .createSignedUrl(path, SIGNED_URL_TTL_SECONDS);
  if (error) {
    console.error("[storage] signed URL failed", { bucket: BRANDING_BUCKET, message: error.message });
    return null;
  }
  return data.signedUrl;
}
