import "server-only";

import type { CsvRejection } from "./dto";
import { RECON_CSV_MAX_BYTES, type CsvResult } from "./csv-core";

const CSV_MIME_TYPES = new Set(["text/csv", "application/csv", "application/vnd.ms-excel", "text/plain", ""]);

const reject = (fileError: CsvRejection["fileError"], detail: string | null = null, rowErrors: CsvRejection["rowErrors"] = []): CsvRejection => ({
  ok: false, error: "invalid_input", fileError, detail, rowErrors,
});

/** FormData `file` -> parsed rows. UTF-8 .csv only, 2 MB; no DB access. */
export async function readCsvUpload<T>(formData: FormData, parse: (text: string) => CsvResult<T>): Promise<{ ok: true; rows: T[] } | CsvRejection> {
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return reject("empty");
  if (file.size > RECON_CSV_MAX_BYTES) return reject("too_large");
  if (!CSV_MIME_TYPES.has(file.type) || !/\.csv$/i.test(file.name)) return reject("unsupported_type");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } catch (err) {
    if (err instanceof TypeError) return reject("binary");
    throw err;
  }
  const res = parse(text);
  return res.ok ? res : reject(res.fileError ?? null, res.detail ?? null, res.errors);
}
