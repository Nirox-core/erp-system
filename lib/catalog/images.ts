/**
 * Product image limits shared by the upload action and the product form (client-safe).
 * The count cap is enforced again by the `product_images_limit` trigger (22023 / DETAIL image_limit).
 * One file per `uploadProductImageAction` call keeps each request under the 6 MB Server Action body
 * limit (next.config.ts); the client uploads selected files one after another after create.
 */
export const PRODUCT_IMAGE_MAX_COUNT = 8;
export const PRODUCT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const PRODUCT_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

/** fieldErrors.image codes returned by uploadProductImageAction. */
export type ProductImageErrorCode = "required" | "too_large" | "unsupported_type" | "limit_reached";
