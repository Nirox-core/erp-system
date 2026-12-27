/** Spreads the POS cart discount over the lines. Pure, node-testable; the server prices and re-checks every line. */
import { formatUnits, isPlainDecimal, lineGross, parseUnits, shareOf, sumUnits } from "../money/decimal.ts";

export type CartDiscountLine = { quantity: string; unitPrice: string; discount: string; isTransportService?: boolean };

const ZERO = BigInt(0);
const units = (value: string) => (isPlainDecimal(value) ? parseUnits(value) : ZERO);

/** Each line's own discount plus its share. Transport is passed on as charged: with nothing else in the cart the discount applies to nothing. */
export function spreadCartDiscount(lines: readonly CartDiscountLine[], cartDiscount: string, minorUnits: number): string[] {
  const out = lines.map((line) => units(line.discount));
  const extra = units(cartDiscount);
  const targets = lines.flatMap((line, i) => (line.isTransportService ? [] : [i]));
  if (extra > ZERO && targets.length > 0) {
    const gross = targets.map((i) => lineGross(units(lines[i].quantity), units(lines[i].unitPrice), 4));
    const whole = sumUnits(gross);
    let left = extra;
    targets.forEach((i, n) => {
      const last = n === targets.length - 1;
      // Nothing has a price yet: the first line takes it, and the server says when it is more than the line.
      const share = whole === ZERO ? (n === 0 ? extra : ZERO) : last ? left : shareOf(extra, gross[n], whole, minorUnits);
      left -= share;
      out[i] += share;
    });
  }
  return out.map((value) => formatUnits(value));
}
