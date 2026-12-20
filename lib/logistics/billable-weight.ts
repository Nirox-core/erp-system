/**
 * Billable weight = max(dead, volumetric) per carton, summed over the shipment. BigInt only.
 * Must match app.courier_volumetric_kg() / app.rpc_shipment_create() in migration 020: the database
 * recomputes these values when the shipment is booked.
 */
import type { VolumetricUnit } from "../../adapters/courier/types.ts";
import { divRound, formatUnits, MoneyError, parseUnits } from "../money/decimal.ts";

export type BoxInput = { weightKg: string; lengthCm: string; widthCm: string; heightCm: string };
export type BoxWeight = { deadKg: string; volumetricKg: string; billableKg: string };
export type BillableWeight = BoxWeight & { boxes: BoxWeight[] };

const ZERO = BigInt(0);
const TEN_4 = BigInt(10_000);
// 1 lb = 0.45359237 kg and 1 in3 = 16.387064 cm3 (both exact): scaled by 1e8 and 1e6.
const LB_IN_KG_E8 = BigInt(45_359_237);
const IN3_IN_CM3_E6 = BigInt(16_387_064);
const E2 = BigInt(100);

function volumetricUnits(box: BoxInput, divisor: bigint, unit: VolumetricUnit): bigint {
  // l * w * h is scale 12 and the divisor scale 4; the result is scale 4, rounded once.
  const volume = parseUnits(box.lengthCm) * parseUnits(box.widthCm) * parseUnits(box.heightCm);
  if (unit === "in3_per_lb") return divRound(volume * LB_IN_KG_E8, IN3_IN_CM3_E6 * E2 * divisor * TEN_4);
  return divRound(volume, divisor * TEN_4);
}

export function volumetricKg(box: BoxInput, divisor: string, unit: VolumetricUnit): string {
  return formatUnits(volumetricUnits(box, parseUnits(divisor), unit), 4);
}

export function billableWeight(boxes: readonly BoxInput[], divisor: string, unit: VolumetricUnit): BillableWeight {
  const d = parseUnits(divisor);
  if (d <= ZERO) throw new MoneyError("volumetric divisor must be positive");
  let dead = ZERO;
  let volumetric = ZERO;
  let billable = ZERO;
  const rows = boxes.map((box): BoxWeight => {
    const w = parseUnits(box.weightKg);
    const v = volumetricUnits(box, d, unit);
    const b = w > v ? w : v;
    dead += w;
    volumetric += v;
    billable += b;
    return { deadKg: formatUnits(w, 4), volumetricKg: formatUnits(v, 4), billableKg: formatUnits(b, 4) };
  });
  return { boxes: rows, deadKg: formatUnits(dead, 4), volumetricKg: formatUnits(volumetric, 4), billableKg: formatUnits(billable, 4) };
}
