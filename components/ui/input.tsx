"use client"

import * as React from "react"

import { useFieldSlot } from "@/components/ui/field-slot"
import { cn } from "@/lib/utils"

const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
  ({ className, type, ...props }, ref) => {
    const { aria, error } = useFieldSlot(props)
    return (
      <>
      <input
        type={type}
        className={cn(
          "flex h-control min-h-control w-full rounded-md border border-input bg-transparent px-3 py-1 text-field text-foreground shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-[invalid=true]:border-destructive aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-destructive disabled:cursor-not-allowed disabled:opacity-50",
          className
        )}
        ref={ref}
        {...props}
        {...aria}
      />
      {error}
      </>
    )
  }
)
Input.displayName = "Input"

export { Input }
