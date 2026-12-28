"use client";

import * as React from "react";

import { useFieldSlot } from "@/components/ui/field-slot";
import { cn } from "@/lib/utils";

const Textarea = React.forwardRef<HTMLTextAreaElement, React.ComponentProps<"textarea">>(
  ({ className, ...props }, ref) => {
    const { aria, error } = useFieldSlot(props);
    return (
      <>
    <textarea
      ref={ref}
      className={cn(
        "flex min-h-20 w-full rounded-md border border-input bg-transparent px-3 py-2 text-field text-foreground shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-[invalid=true]:border-destructive aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-destructive disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
      {...aria}
    />
      {error}
      </>
    );
  }
);
Textarea.displayName = "Textarea";

export { Textarea };
