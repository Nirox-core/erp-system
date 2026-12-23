import type { AiDocument } from "../../adapters/ai/types.ts";
import { sniffImage } from "../storage/image-sniff.ts";
import { BILL_MAX_BYTES } from "./schemas.ts";

/** Decides the type from the bytes. The browser's MIME type and file name are never used. Pure. */
export function sniffBill(bytes: Uint8Array): { ok: true; mime: AiDocument["mime"] } | { ok: false; reason: "empty" | "too_large" | "unsupported_type" } {
  if (bytes.length === 0) return { ok: false, reason: "empty" };
  if (bytes.length > BILL_MAX_BYTES) return { ok: false, reason: "too_large" };
  if (bytes.length > 8 && String.fromCharCode(...bytes.slice(0, 5)) === "%PDF-") return { ok: true, mime: "application/pdf" };
  const image = sniffImage(bytes);
  return image ? { ok: true, mime: image.mime } : { ok: false, reason: "unsupported_type" };
}
