import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

/** The tick of a table row or of "select all": 44 px to touch, while the box itself stays small. A near miss never opens the row. */
export function RowCheckbox({ className, ...props }: Omit<ComponentProps<"input">, "type">) {
  return (
    <label className="-mx-2 flex min-h-11 min-w-11 cursor-pointer items-center justify-center" onClick={(e) => e.stopPropagation()}>
      <input type="checkbox" className={cn("size-4 cursor-pointer disabled:cursor-not-allowed", className)} {...props} />
    </label>
  );
}
