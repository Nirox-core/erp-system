const HEX = /^#([0-9a-fA-F]{6})$/;

/** Default accent (slate-900) when a tenant has not set one. */
export const DEFAULT_ACCENT = "#0f172a";

function hexToHsl(hex: string): [number, number, number] {
  const match = HEX.exec(hex);
  const value = match?.[1] ?? DEFAULT_ACCENT.slice(1);
  const r = parseInt(value.slice(0, 2), 16) / 255;
  const g = parseInt(value.slice(2, 4), 16) / 255;
  const b = parseInt(value.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  return [Math.round(h * 360), Math.round(s * 100), Math.round(l * 100)];
}

/**
 * CSS custom properties for the tenant accent. Only a validated #RRGGBB (DB CHECK + Zod) ever
 * reaches here, and the output is numeric HSL, so nothing user-controlled lands in CSS.
 * Dark mode gets a lightened variant so very dark brand colours stay visible.
 */
export function accentStyle(hex: string | null): Record<string, string> {
  const [h, s, l] = hexToHsl(hex && HEX.test(hex) ? hex : DEFAULT_ACCENT);
  const darkL = Math.max(l, 62);
  const darkS = s < 10 ? s : Math.max(s, 55);
  return {
    "--tenant-accent-light": `${h} ${s}% ${Math.min(l, 45)}%`,
    "--tenant-accent-dark": `${h} ${darkS}% ${darkL}%`,
  };
}
