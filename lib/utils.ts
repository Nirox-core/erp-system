import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/** Custom font-size tokens must not be treated as text colors (`text-field` + `text-foreground`). */
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": ["text-body", "text-field", "text-page-title", "text-kpi"],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
