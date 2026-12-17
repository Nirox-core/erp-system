import { cn } from "@/lib/utils";

/** Static meter (no client JS). `value` is 0-100; null renders an "unlimited" track. */
function Progress({
  value,
  label,
  className,
}: {
  value: number | null;
  label: string;
  className?: string;
}) {
  const clamped = value === null ? 0 : Math.min(100, Math.max(0, value));
  const tone = clamped >= 90 ? "bg-destructive" : clamped >= 75 ? "bg-amber-500" : "bg-[hsl(var(--tenant-accent))]";
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value === null ? undefined : clamped}
      className={cn("h-1.5 w-full overflow-hidden rounded-full bg-muted", className)}
    >
      <div className={cn("h-full rounded-full transition-[width]", tone)} style={{ width: `${clamped}%` }} />
    </div>
  );
}

export { Progress };
