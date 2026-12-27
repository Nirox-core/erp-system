"use client";

import { X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useActionMessage } from "@/components/settings/use-action-message";
import type { ActionFailure } from "@/lib/db/errors";
import { addToasts, createToastTimer, dropGroupErrors, TOAST_MS, toastLift, type ToastBatch, type ToastItem, type ToastTimer } from "@/lib/forms/toast-queue";

const EVENT = "oms:toast";
const FADE_MS = 200;
/** Rows the pop-ups must not cover: every submit button, and any row marked data-form-actions. */
const ACTION_ROWS = "[data-form-actions], button[type='submit']";

type ToastEvent = ToastBatch | { dismissErrorsOf: string };
type ToastOptions = { groupKey?: string };

const send = (detail: ToastEvent) => window.dispatchEvent(new CustomEvent<ToastEvent>(EVENT, { detail }));

/** Positive confirmation (neutral styling, role="status"). With a groupKey it replaces that form's error pop-ups. */
export function toastSuccess(message: string, options: ToastOptions = {}): void {
  send({ messages: [message], tone: "success", ...options });
}
export function toastError(message: string, options: ToastOptions = {}): void {
  send({ messages: [message], tone: "error", ...options });
}
/** All wrong fields of one save, in form order. */
export function toastErrors(messages: readonly string[], options: ToastOptions = {}): void {
  if (messages.length > 0) send({ messages, tone: "error", ...options });
}
export function dismissToastErrors(groupKey: string): void {
  send({ dismissErrorsOf: groupKey });
}

/** Reports a failed server action to the shell's toaster (no silent failures). */
export function useActionErrorToast() {
  const toMessage = useActionMessage();
  return useCallback((failure: ActionFailure) => toastError(toMessage(failure)), [toMessage]);
}

let lastId = 0;
const nextId = () => ++lastId;

/**
 * Rendered once by each shell. Bottom right, newest on top, gone after 5 seconds. The timers stand still while the mouse or the
 * keyboard focus is on any pop-up. Anything that needs a decision belongs in the form or page, not here.
 */
export function Toaster() {
  const tCommon = useTranslations("common");
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [leaving, setLeaving] = useState<ReadonlySet<number>>(new Set());
  const boxRef = useRef<HTMLDivElement>(null);
  const cameFrom = useRef<HTMLElement | null>(null);
  const timers = useRef(new Map<number, ToastTimer>());
  const hold = useRef({ hover: false, focus: false });
  /** Pop-ups that already fade: these go on, or an invisible one would stay in the way. */
  const fading = useRef(new Set<number>());

  const applyHold = useCallback(() => {
    const paused = hold.current.hover || hold.current.focus;
    timers.current.forEach((timer, id) => (paused && !fading.current.has(id) ? timer.pause() : timer.resume()));
  }, []);
  const holdBy = (by: "hover" | "focus", on: boolean) => {
    hold.current[by] = on;
    applyHold();
  };

  useEffect(() => {
    const onToast = (e: Event) => {
      const detail = (e as CustomEvent<ToastEvent>).detail;
      setToasts((list) => ("dismissErrorsOf" in detail ? dropGroupErrors(list, detail.dismissErrorsOf) : addToasts(list, detail, nextId)));
    };
    const running = timers.current;
    window.addEventListener(EVENT, onToast);
    return () => {
      window.removeEventListener(EVENT, onToast);
      running.forEach((timer) => timer.cancel());
      running.clear();
    };
  }, []);

  // A modal drawer pulls the focus back from everything outside of it. Layout effect: this listener is added before the ones of
  // any drawer, and after React's own, so only the drawer does not hear of a move to or from the pop-ups.
  useLayoutEffect(() => {
    const inside = (target: EventTarget | null) => target instanceof Node && Boolean(boxRef.current?.contains(target));
    const keepFocus = (e: FocusEvent) => {
      if (inside(e.target) || inside(e.relatedTarget)) e.stopImmediatePropagation();
    };
    // Tab cannot leave an open drawer, so a key leads to the pop-ups.
    const onKey = (e: KeyboardEvent) => {
      const first = e.key === "F9" ? boxRef.current?.querySelector("button") : null;
      if (!first) return;
      e.preventDefault();
      if (!inside(document.activeElement)) cameFrom.current = document.activeElement as HTMLElement | null;
      first.focus();
    };
    document.addEventListener("focusin", keepFocus);
    document.addEventListener("focusout", keepFocus);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("focusin", keepFocus);
      document.removeEventListener("focusout", keepFocus);
      document.removeEventListener("keydown", onKey);
    };
  }, []);
  const close = (id: number) => {
    // The focused button goes away: on to the next pop-up, else back to where F9 was pressed.
    const others = [...(boxRef.current?.querySelectorAll<HTMLElement>("[data-toast-item] button") ?? [])].filter((b) => b !== document.activeElement);
    if (boxRef.current?.contains(document.activeElement)) (others[0] ?? cameFrom.current)?.focus();
    setToasts((list) => list.filter((x) => x.id !== id));
  };

  useEffect(() => {
    const remove = (id: number) => setToasts((list) => list.filter((x) => x.id !== id));
    for (const { id } of toasts) {
      if (timers.current.has(id)) continue;
      const fadeOut = () => {
        fading.current.add(id);
        setLeaving((ids) => new Set([...ids, id]));
        timers.current.set(id, createToastTimer(FADE_MS, () => remove(id)));
      };
      timers.current.set(id, createToastTimer(TOAST_MS, fadeOut));
    }
    timers.current.forEach((timer, id) => {
      if (toasts.some((x) => x.id === id)) return;
      timer.cancel();
      timers.current.delete(id);
      fading.current.delete(id);
    });
    // A removed pop-up sends no "leave" or "blur".
    if (toasts.length === 0) hold.current.hover = false;
    if (!boxRef.current?.contains(document.activeElement)) hold.current.focus = false;
    applyHold();
  }, [toasts, applyHold]);

  // Forms differ in where Save sits and scroll underneath, so the free place is measured while pop-ups are up.
  useLayoutEffect(() => {
    if (toasts.length === 0) return;
    const place = () => {
      const box = boxRef.current;
      if (!box) return;
      const current = parseFloat(box.style.getPropertyValue("--toast-lift")) || 0;
      const rect = box.getBoundingClientRect();
      const dialogs = document.querySelectorAll('[role="dialog"][data-state="open"]:not([data-radix-popper-content-wrapper] *)');
      const layer = dialogs[dialogs.length - 1] ?? document;
      const obstacles = [...layer.querySelectorAll(ACTION_ROWS)]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.right > rect.left && r.left < rect.right && r.bottom > 0 && r.top < window.innerHeight);
      const lift = toastLift({ bottom: rect.bottom + current, height: rect.height, obstacles });
      if (Math.abs(lift - current) >= 1) box.style.setProperty("--toast-lift", `${lift}px`);
    };
    place();
    const watch = setInterval(() => {
      place();
      // A pop-up closed under the mouse sends no "leave".
      if (hold.current.hover && !boxRef.current?.matches(":hover")) {
        hold.current.hover = false;
        applyHold();
      }
    }, 200);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      clearInterval(watch);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [toasts, applyHold]);

  return (
    // Any aria-live keeps the box readable while a modal drawer hides the rest of the page from screen readers; "off", because
    // each pop-up announces itself.
    <div
      ref={boxRef}
      data-toast
      role="region"
      aria-live="off"
      aria-label={tCommon("popups")}
      className="pointer-events-none fixed inset-x-3 bottom-[calc(var(--toast-offset)+var(--toast-lift,0px))] z-[60] flex flex-col gap-2 sm:left-auto sm:right-4 sm:w-96"
      onMouseEnter={() => holdBy("hover", true)}
      onMouseLeave={() => holdBy("hover", false)}
      onFocus={() => holdBy("focus", true)}
      onBlur={() => holdBy("focus", false)}
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role={toast.tone === "error" ? "alert" : "status"}
          data-toast-item={toast.tone}
          className={`pointer-events-auto flex w-full items-center gap-3 rounded-md border bg-background py-2 pl-4 pr-2 text-sm shadow-md transition-opacity duration-200 animate-in fade-in-0 slide-in-from-bottom-2 motion-reduce:animate-none motion-reduce:transition-none ${toast.tone === "error" ? "border-destructive/40" : ""} ${leaving.has(toast.id) ? "opacity-0" : ""}`}
        >
          <p className={`min-w-0 flex-1 break-words tabular-nums ${toast.tone === "error" ? "text-destructive" : ""}`}>
            {toast.more > 0 ? tCommon("moreFields", { count: toast.more }) : toast.message}
          </p>
          <button
            type="button"
            className="-my-1 inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:size-11"
            aria-label={tCommon("close")}
            onClick={() => close(toast.id)}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}
