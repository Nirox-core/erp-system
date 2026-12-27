"use client";

import { Check } from "lucide-react";
import type { ComponentProps, KeyboardEvent, ReactNode } from "react";

import { cn } from "@/lib/utils";

/** Everything the arrow keys stop at. */
const NAV = "[data-nav]:not(:disabled)";
const COLUMN = "[data-nav-column]";

const stops = (root: Element | null) => (root ? [...root.querySelectorAll<HTMLElement>(NAV)].filter((el) => el.getClientRects().length > 0) : []);

export function focusFirstStop(root: Element | null): void {
  (stops(root)[0] ?? root?.querySelector<HTMLElement>("input, select, button"))?.focus();
}

/** Up and Down inside a column, Left and Right between columns. Text fields and menus keep their own keys. */
export function moveInPanel(event: KeyboardEvent<HTMLElement>, leaveTop: () => void): void {
  const from = event.target as HTMLElement;
  if (!from.matches("[data-nav]")) return;
  const column = from.closest(COLUMN);
  const here = stops(column);
  const at = here.indexOf(from);
  let to: HTMLElement | undefined;
  switch (event.key) {
    case "ArrowDown":
      to = here[at + 1];
      break;
    case "ArrowUp":
      if (at === 0) leaveTop();
      to = here[at - 1];
      break;
    case "Home":
      to = here[0];
      break;
    case "End":
      to = here.at(-1);
      break;
    case "ArrowRight":
    case "ArrowLeft": {
      const columns = [...event.currentTarget.querySelectorAll(COLUMN)];
      const next = stops(columns[columns.indexOf(column!) + (event.key === "ArrowRight" ? 1 : -1)] ?? null);
      to = next[Math.min(at, next.length - 1)];
      break;
    }
    default:
      return;
  }
  event.preventDefault();
  to?.focus();
}

export function PanelColumn({ title, icon, children, className }: { title: string; icon: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section data-nav-column aria-label={title} className={cn("min-w-0 space-y-1 p-3", className)}>
      <h3 className="flex items-center gap-2 px-2 pb-1 text-sm font-semibold max-sm:sr-only [&_svg]:size-4 [&_svg]:text-muted-foreground">
        {icon}
        {title}
      </h3>
      {children}
    </section>
  );
}

/** After a change that may have removed the focused button: the keyboard goes on in the same column, not at the top of the page. */
export function keepFocusIn(column: Element | null): void {
  requestAnimationFrame(() => {
    const at = document.activeElement;
    if (column?.isConnected && (!at || at === document.body)) focusFirstStop(column);
  });
}
export const columnOf = (el: Element): Element | null => el.closest(COLUMN);

export const ROW = "flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent sm:min-h-8";

/** A choice that applies the moment it is ticked. */
export function CheckRow({ checked, children, className, ...props }: Omit<ComponentProps<"button">, "type" | "role"> & { checked: boolean }) {
  return (
    <button type="button" role="checkbox" aria-checked={checked} data-nav className={cn(ROW, className)} {...props}>
      <span
        aria-hidden="true"
        className={cn("flex size-4 shrink-0 items-center justify-center rounded border", checked ? "border-primary bg-primary text-primary-foreground" : "border-input")}
      >
        {checked ? <Check className="size-3" /> : null}
      </span>
      <span className="min-w-0 truncate">{children}</span>
    </button>
  );
}
