import "server-only";

import { toPdfImage, type PdfImage } from "@/lib/documents/pdf-image";
import { downloadProductImage } from "@/lib/supabase/storage";

const MAX_THUMBNAILS = 60;
const PARALLEL = 4;

/**
 * Thumbnails for a quotation PDF, keyed by line number. Bytes are read server-side from the private
 * bucket under the tenant's own prefix; a file that is missing or not embeddable is left out.
 */
export async function loadQuoteThumbnails(
  tenantId: string,
  images: readonly { lineNo: number; path: string }[]
): Promise<Map<number, PdfImage>> {
  const paths = [...new Set(images.slice(0, MAX_THUMBNAILS).map((i) => i.path))];
  const decoded = new Map<string, PdfImage>();
  for (let at = 0; at < paths.length; at += PARALLEL) {
    await Promise.all(
      paths.slice(at, at + PARALLEL).map(async (path) => {
        const bytes = await downloadProductImage(tenantId, path);
        const image = bytes && toPdfImage(bytes);
        if (image) decoded.set(path, image);
      })
    );
  }
  const out = new Map<number, PdfImage>();
  for (const { lineNo, path } of images) {
    const image = decoded.get(path);
    if (image) out.set(lineNo, image);
  }
  return out;
}
