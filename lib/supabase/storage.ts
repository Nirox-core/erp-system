import "server-only";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { getStorageEnv } from "@/lib/env";

export const BRANDING_BUCKET = "tenant-branding";
export const PRODUCT_IMAGES_BUCKET = "product-images";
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

// ---------------------------------------------------------------------------
// Product images (private bucket; path `{tenantId}/products/{productId}/{uuid}.{ext}`)
// ---------------------------------------------------------------------------
function assertProductImagePath(tenantId: string, productId: string, path: string): void {
  assertTenantPath(tenantId, path);
  if (!path.startsWith(`${tenantId}/products/${productId}/`)) {
    throw new Error("Storage path is outside the product prefix");
  }
}

export async function uploadProductImageObject(
  tenantId: string,
  productId: string,
  path: string,
  bytes: Uint8Array,
  contentType: string
): Promise<void> {
  assertProductImagePath(tenantId, productId, path);
  const { error } = await getStorage()
    .storage.from(PRODUCT_IMAGES_BUCKET)
    .upload(path, bytes, { contentType, upsert: false, cacheControl: "300" });
  if (error) throw new Error(`Product image upload failed: ${error.message}`);
}

export async function removeProductImageObjects(tenantId: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  for (const path of paths) assertTenantPath(tenantId, path);
  const { error } = await getStorage().storage.from(PRODUCT_IMAGES_BUCKET).remove(paths);
  if (error) throw new Error(`Product image cleanup failed: ${error.message}`);
}

/** Batch short-lived signed URLs. A failed path maps to null (logged), never to a public URL. */
export async function signProductImageUrls(
  tenantId: string,
  paths: string[]
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (paths.length === 0) return out;
  for (const path of paths) assertTenantPath(tenantId, path);
  const { data, error } = await getStorage()
    .storage.from(PRODUCT_IMAGES_BUCKET)
    .createSignedUrls(paths, SIGNED_URL_TTL_SECONDS);
  if (error) {
    console.error("[storage] product image signing failed", { bucket: PRODUCT_IMAGES_BUCKET, message: error.message });
    for (const path of paths) out.set(path, null);
    return out;
  }
  for (const entry of data) {
    if (!entry.path) continue;
    if (entry.error) {
      console.error("[storage] product image signing failed", { path: entry.path, message: entry.error });
    }
    out.set(entry.path, entry.signedUrl ?? null);
  }
  for (const path of paths) if (!out.has(path)) out.set(path, null);
  return out;
}
