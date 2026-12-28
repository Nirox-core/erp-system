import "server-only";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { looksLikePdf } from "@/lib/documents/pdf";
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

/** Server-side read of one product image (PDF thumbnails). Null + logged when it cannot be read. */
export async function downloadProductImage(tenantId: string, path: string): Promise<Uint8Array | null> {
  assertTenantPath(tenantId, path);
  const { data, error } = await getStorage().storage.from(PRODUCT_IMAGES_BUCKET).download(path);
  if (error || !data) {
    console.error("[storage] product image download failed", { bucket: PRODUCT_IMAGES_BUCKET, message: error?.message ?? "empty" });
    return null;
  }
  return new Uint8Array(await data.arrayBuffer());
}

// ---------------------------------------------------------------------------
// Marketplace invoice / credit-note PDFs (private bucket `marketplace-invoices`;
// path `{tenantId}/{connectionId}/{invoice|credit_note}/{file}.pdf`, written by the sync worker)
// ---------------------------------------------------------------------------
export const MARKETPLACE_DOCS_BUCKET = "marketplace-invoices";
const DOC_PATH = /^[0-9a-f-]{36}\/[0-9a-f-]{36}\/(invoice|credit_note)\/[A-Za-z0-9._-]{1,120}\.pdf$/;

function assertDocumentPath(tenantId: string, path: string): void {
  assertTenantPath(tenantId, path);
  if (!DOC_PATH.test(path)) throw new Error("Storage path is not a marketplace document path");
}

export async function uploadMarketplaceDocument(tenantId: string, path: string, bytes: Uint8Array): Promise<void> {
  assertDocumentPath(tenantId, path);
  const { error } = await getStorage()
    .storage.from(MARKETPLACE_DOCS_BUCKET)
    // upsert: a re-fetched document replaces the earlier copy at the same deterministic path.
    .upload(path, bytes, { contentType: "application/pdf", upsert: true, cacheControl: "0" });
  if (error) throw new Error(`Marketplace document upload failed: ${error.message}`);
}

/** Short-lived signed URL for one stored document (null + logged on failure, never public). */
export async function signMarketplaceDocumentUrl(tenantId: string, path: string, downloadName: string): Promise<string | null> {
  assertDocumentPath(tenantId, path);
  const { data, error } = await getStorage()
    .storage.from(MARKETPLACE_DOCS_BUCKET)
    .createSignedUrl(path, 120, { download: downloadName });
  if (error) {
    console.error("[storage] marketplace document signing failed", { bucket: MARKETPLACE_DOCS_BUCKET, message: error.message });
    return null;
  }
  return data.signedUrl;
}

/** Server-side download for bulk ZIP exports (bytes never pass through a public URL). */
export async function downloadMarketplaceDocument(tenantId: string, path: string): Promise<Uint8Array | null> {
  assertDocumentPath(tenantId, path);
  const { data, error } = await getStorage().storage.from(MARKETPLACE_DOCS_BUCKET).download(path);
  if (error || !data) {
    console.error("[storage] marketplace document download failed", { bucket: MARKETPLACE_DOCS_BUCKET, message: error?.message ?? "empty" });
    return null;
  }
  return new Uint8Array(await data.arrayBuffer());
}

// ---------------------------------------------------------------------------
// Shipping labels and handover manifests (private bucket `shipping-labels`):
//   {tenantId}/labels/{shipmentId}/{file}.pdf   {tenantId}/manifests/{manifestId}.pdf
// ---------------------------------------------------------------------------
export const SHIPPING_LABELS_BUCKET = "shipping-labels";
const SHIPPING_PATH =
  /^[0-9a-f-]{36}\/(?:labels\/[0-9a-f-]{36}\/[A-Za-z0-9_-]{1,80}|manifests\/[0-9a-f-]{36}|[0-9a-f-]{36}\/(?:original|cropped)-[0-9a-f-]{36})\.pdf$/;
const MAX_SHIPPING_PDF_BYTES = 4 * 1024 * 1024;

function assertShippingPath(tenantId: string, path: string): void {
  assertTenantPath(tenantId, path);
  if (!SHIPPING_PATH.test(path)) throw new Error("Storage path is not a shipping document path");
}

/** Refuses anything that is not a PDF of a sane size, whoever supplied the bytes. */
export async function uploadShippingDocument(tenantId: string, path: string, bytes: Uint8Array): Promise<void> {
  assertShippingPath(tenantId, path);
  if (bytes.length > MAX_SHIPPING_PDF_BYTES || !looksLikePdf(bytes)) throw new Error("Shipping document is not a valid PDF");
  const { error } = await getStorage()
    .storage.from(SHIPPING_LABELS_BUCKET)
    .upload(path, bytes, { contentType: "application/pdf", upsert: true, cacheControl: "0" });
  if (error) throw new Error(`Shipping document upload failed: ${error.message}`);
}

/** Two-minute signed URL (null + logged on failure, never public). */
export async function signShippingDocumentUrl(tenantId: string, path: string): Promise<string | null> {
  assertShippingPath(tenantId, path);
  const { data, error } = await getStorage().storage.from(SHIPPING_LABELS_BUCKET).createSignedUrl(path, 120);
  if (error) {
    console.error("[storage] shipping document signing failed", { bucket: SHIPPING_LABELS_BUCKET, message: error.message });
    return null;
  }
  return data.signedUrl;
}

/** Server-side read of one stored shipping PDF. Null + logged when it cannot be read. */
export async function downloadShippingDocument(tenantId: string, path: string): Promise<Uint8Array | null> {
  assertShippingPath(tenantId, path);
  const { data, error } = await getStorage().storage.from(SHIPPING_LABELS_BUCKET).download(path);
  if (error || !data) {
    console.error("[storage] shipping document download failed", { bucket: SHIPPING_LABELS_BUCKET, message: error?.message ?? "empty" });
    return null;
  }
  return new Uint8Array(await data.arrayBuffer());
}

export async function removeShippingDocuments(tenantId: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  for (const path of paths) assertShippingPath(tenantId, path);
  const { error } = await getStorage().storage.from(SHIPPING_LABELS_BUCKET).remove(paths);
  if (error) throw new Error(`Shipping document cleanup failed: ${error.message}`);
}

export function orderLabelObjectPath(tenantId: string, orderId: string, kind: "original" | "cropped", objectId: string): string {
  return `${tenantId}/${orderId}/${kind}-${objectId}.pdf`;
}
