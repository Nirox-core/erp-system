/**
 * Minimal, dependency-free PDF 1.4 writer for business documents (text, rules, shaded boxes).
 * Uses the base-14 Helvetica / Helvetica-Bold / Courier fonts with WinAnsi encoding, so no font
 * files are embedded. Output is pure ASCII (non-ASCII bytes are octal-escaped inside strings),
 * which keeps byte offsets in the xref table exact; image streams are carried one char per byte.
 * Pure, node-testable.
 *
 * Characters outside Latin-1 (e.g. Devanagari, Arabic, CJK, the rupee sign) cannot be shown by
 * the base-14 fonts and are replaced with "?". Documents print ISO currency codes, never symbols.
 */

import type { PdfImage } from "./pdf-image.ts";

export type PdfFont = "regular" | "bold" | "mono";
export type TextAlign = "left" | "right" | "center";

const FONT_RESOURCE: Record<PdfFont, string> = { regular: "F1", bold: "F2", mono: "F3" };

// AFM advance widths (1/1000 em) for ASCII 32..126.
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833,
  722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556,
  556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334,
  260, 334, 584,
];
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833,
  722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611,
  556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389,
  280, 389, 584,
];

/** Replace characters the base-14 fonts cannot show; normalise whitespace / control chars. */
export function pdfSafeText(value: string): string {
  let out = "";
  for (const ch of value.normalize("NFC")) {
    const code = ch.codePointAt(0) ?? 63;
    if (code === 9 || code === 10 || code === 13) out += " ";
    else if (code < 32 || (code >= 127 && code < 160)) continue;
    else if (code > 255) out += "?";
    else out += ch;
  }
  return out;
}

export function textWidth(text: string, size: number, font: PdfFont = "regular"): number {
  const safe = pdfSafeText(text);
  if (font === "mono") return (safe.length * 600 * size) / 1000;
  const table = font === "bold" ? HELVETICA_BOLD : HELVETICA;
  let units = 0;
  for (const ch of safe) {
    const code = ch.charCodeAt(0);
    units += code >= 32 && code <= 126 ? table[code - 32] : 556;
  }
  return (units * size) / 1000;
}

/** Greedy word wrap to `maxWidth` points; words longer than a line are hard-split. */
export function wrapText(text: string, maxWidth: number, size: number, font: PdfFont = "regular"): string[] {
  const words = pdfSafeText(text).split(" ").filter((w) => w.length > 0);
  const lines: string[] = [];
  let current = "";
  const push = (word: string) => {
    let w = word;
    while (textWidth(w, size, font) > maxWidth && w.length > 1) {
      let cut = w.length - 1;
      while (cut > 1 && textWidth(w.slice(0, cut), size, font) > maxWidth) cut -= 1;
      if (current) {
        lines.push(current);
        current = "";
      }
      lines.push(w.slice(0, cut));
      w = w.slice(cut);
    }
    const candidate = current ? `${current} ${w}` : w;
    if (textWidth(candidate, size, font) <= maxWidth) current = candidate;
    else {
      if (current) lines.push(current);
      current = w;
    }
  };
  for (const word of words) push(word);
  if (current) lines.push(current);
  return lines.length ? lines : [""];
}

function escapeString(text: string): string {
  let out = "";
  for (const ch of pdfSafeText(text)) {
    const code = ch.charCodeAt(0);
    if (ch === "\\" || ch === "(" || ch === ")") out += `\\${ch}`;
    else if (code > 126) out += `\\${code.toString(8).padStart(3, "0")}`;
    else out += ch;
  }
  return out;
}

const num = (n: number): string => (Math.round(n * 100) / 100).toString();

export class PdfPage {
  readonly width: number;
  readonly height: number;
  private readonly ops: string[] = [];
  readonly images: PdfImage[] = [];

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  /** `y` is measured from the top edge (document layout coordinates). */
  text(x: number, y: number, value: string, opts: { size?: number; font?: PdfFont; align?: TextAlign; gray?: number } = {}): void {
    const size = opts.size ?? 9;
    const font = opts.font ?? "regular";
    const w = textWidth(value, size, font);
    const left = opts.align === "right" ? x - w : opts.align === "center" ? x - w / 2 : x;
    const gray = opts.gray ?? 0;
    this.ops.push(
      `BT ${num(gray)} g /${FONT_RESOURCE[font]} ${num(size)} Tf ${num(left)} ${num(this.height - y)} Td (${escapeString(value)}) Tj ET`
    );
  }

  line(x1: number, y1: number, x2: number, y2: number, width = 0.5, gray = 0.75): void {
    this.ops.push(`${num(gray)} G ${num(width)} w ${num(x1)} ${num(this.height - y1)} m ${num(x2)} ${num(this.height - y2)} l S`);
  }

  rect(x: number, y: number, w: number, h: number, fillGray = 0.95): void {
    this.ops.push(`${num(fillGray)} g ${num(x)} ${num(this.height - y - h)} ${num(w)} ${num(h)} re f`);
  }

  /** Square module pattern (QR code) as one filled vector path; top-left at (x, y). The caller leaves the quiet zone. */
  matrix(x: number, y: number, size: number, modules: readonly (readonly boolean[])[]): void {
    const unit = size / modules.length;
    const path: string[] = [];
    modules.forEach((row, r) => {
      const top = this.height - y - r * unit;
      const bottom = this.height - y - (r + 1) * unit;
      for (let c = 0; c < row.length; c += 1) {
        if (!row[c]) continue;
        const from = c;
        while (c + 1 < row.length && row[c + 1]) c += 1;
        // Shared edges are rounded to the same value on both sides, so no white hairlines appear between modules.
        const [left, right] = [x + from * unit, x + (c + 1) * unit];
        path.push(`${num(left)} ${num(bottom)} m ${num(right)} ${num(bottom)} l ${num(right)} ${num(top)} l ${num(left)} ${num(top)} l h`);
      }
    });
    this.ops.push(`0 g ${path.join("\n")} f`);
  }

  /** Draws `image` inside the w x h box (aspect ratio kept, centred); top-left at (x, y). */
  image(x: number, y: number, w: number, h: number, image: PdfImage): void {
    const scale = Math.min(w / image.width, h / image.height);
    const [dw, dh] = [image.width * scale, image.height * scale];
    const left = x + (w - dw) / 2;
    const bottom = this.height - y - h + (h - dh) / 2;
    if (!this.images.includes(image)) this.images.push(image);
    this.ops.push(
      `q ${num(dw)} 0 0 ${num(dh)} ${num(left)} ${num(bottom)} cm /Im${this.images.indexOf(image) + 1} Do Q`
    );
  }

  content(): string {
    return this.ops.join("\n");
  }
}

export class PdfDocument {
  private readonly pages: PdfPage[] = [];
  private readonly title: string;

  constructor(title: string) {
    this.title = title;
  }

  addPage(width: number, height: number): PdfPage {
    const page = new PdfPage(width, height);
    this.pages.push(page);
    return page;
  }

  get pageCount(): number {
    return this.pages.length;
  }

  toBytes(): Uint8Array {
    if (this.pages.length === 0) this.addPage(595.28, 841.89);
    const objects: string[] = [];
    // 1 catalog, 2 pages, 3-5 fonts, 6 info, then (page, content) pairs.
    const pageIds = this.pages.map((_, i) => 7 + i * 2);
    objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
    objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${this.pages.length} >>`;
    objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
    objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
    objects[5] = "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>";
    objects[6] = `<< /Title (${escapeString(this.title)}) /Producer (OmniChannel ERP) >>`;
    // Images follow the pages; one shared object per distinct image.
    const imageIds = new Map<PdfImage, number>();
    for (const image of this.pages.flatMap((p) => p.images)) {
      if (!imageIds.has(image)) imageIds.set(image, 7 + this.pages.length * 2 + imageIds.size);
    }
    for (const [image, id] of imageIds) {
      const chunks: string[] = [];
      for (let at = 0; at < image.data.length; at += 8192) chunks.push(String.fromCharCode(...image.data.subarray(at, at + 8192)));
      objects[id] =
        `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /${image.colorSpace} ` +
        `/BitsPerComponent 8 /Filter /${image.filter} /Length ${image.data.length} >>\nstream\n${chunks.join("")}\nendstream`;
    }
    this.pages.forEach((page, i) => {
      const id = pageIds[i];
      const xobjects = page.images.length
        ? ` /XObject << ${page.images.map((image, n) => `/Im${n + 1} ${imageIds.get(image)} 0 R`).join(" ")} >>`
        : "";
      const stream = page.content();
      objects[id] =
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(page.width)} ${num(page.height)}] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >>${xobjects} >> /Contents ${id + 1} 0 R >>`;
      objects[id + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
    });

    // "____" is replaced by a 4-byte binary marker below (same length, so offsets hold).
    const header = "%PDF-1.4\n%____\n";
    let out = header;
    const offsets: number[] = [];
    for (let id = 1; id < objects.length; id += 1) {
      offsets[id] = out.length;
      out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
    }
    const xrefAt = out.length;
    out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
    for (let id = 1; id < objects.length; id += 1) out += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
    out += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;

    const bytes = new Uint8Array(out.length);
    for (let i = 0; i < out.length; i += 1) bytes[i] = out.charCodeAt(i) & 0xff;
    // Binary marker (4 bytes >= 128) so transfer tools treat the file as binary.
    const marker = header.indexOf("____");
    bytes.set([0xe2, 0xe3, 0xcf, 0xd3], marker);
    return bytes;
  }
}

/** True when `bytes` starts with a PDF header (used before storing adapter-supplied files). */
export function looksLikePdf(bytes: Uint8Array): boolean {
  return bytes.length > 8 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}
