"use client";

import * as React from "react";

import { useFieldSlot } from "@/components/ui/field-slot";
import { cn } from "@/lib/utils";

/** Native <select>: best keyboard/mobile ergonomics for short option lists in forms. */
const NativeSelect = React.forwardRef<HTMLSelectElement, React.ComponentProps<"select">>(
  ({ className, children, ...props }, ref) => {
    const { aria, error } = useFieldSlot(props);
    return (
      <>
    <select
      ref={ref}
      className={cn(
        "flex h-control min-h-control w-full cursor-pointer rounded-md border border-input bg-background px-3 py-1 text-field text-foreground shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-[invalid=true]:border-destructive aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-destructive disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
      {...aria}
    >
      {children}
    </select>
      {error}
      </>
    );
  }
);
NativeSelect.displayName = "NativeSelect";

export { NativeSelect };
