/** GTIN (EAN-13 / EAN-8 / UPC-A / UPC-E) check-digit validation. Pure and client-safe. */

export const BARCODE_TYPES = ["ean13", "ean8", "upc_a", "upc_e", "code128", "qr", "other"] as const;
export type BarcodeType = (typeof BARCODE_TYPES)[number];

const LENGTH: Partial<Record<BarcodeType, number>> = { ean13: 13, ean8: 8, upc_a: 12, upc_e: 8 };

/** Mod-10 GTIN check digit over the body (all digits except the last). */
function gtinCheckDigit(body: string): number {
  let sum = 0;
  for (let i = 0; i < body.length; i += 1) {
    const digit = body.charCodeAt(body.length - 1 - i) - 48;
    sum += i % 2 === 0 ? digit * 3 : digit;
  }
  return (10 - (sum % 10)) % 10;
}

/** UPC-E (number system 0/1, 8 digits) -> UPC-A body + check. Returns null if not expandable. */
export function expandUpcE(code: string): string | null {
  if (!/^[01]\d{7}$/.test(code)) return null;
  const ns = code[0]!;
  const d = code.slice(1, 7);
  const check = code[7]!;
  const last = d[5]!;
  let manufacturer: string;
  let product: string;
  if (last === "0" || last === "1" || last === "2") {
    manufacturer = `${d[0]}${d[1]}${last}00`;
    product = `00${d[2]}${d[3]}${d[4]}`;
  } else if (last === "3") {
    manufacturer = `${d[0]}${d[1]}${d[2]}00`;
    product = `000${d[3]}${d[4]}`;
  } else if (last === "4") {
    manufacturer = `${d[0]}${d[1]}${d[2]}${d[3]}0`;
    product = `0000${d[4]}`;
  } else {
    manufacturer = `${d[0]}${d[1]}${d[2]}${d[3]}${d[4]}`;
    product = `0000${last}`;
  }
  return `${ns}${manufacturer}${product}${check}`;
}

export function isValidGtin(code: string, type: BarcodeType): boolean {
  const length = LENGTH[type];
  if (length === undefined) return true; // code128 / qr / other: no check digit
  if (code.length !== length || !/^\d+$/.test(code)) return false;
  const full = type === "upc_e" ? expandUpcE(code) : code;
  if (!full) return false;
  return gtinCheckDigit(full.slice(0, -1)) === Number(full[full.length - 1]);
}
