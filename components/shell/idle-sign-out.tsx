"use client";

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { signInUrl, type SignInReason } from "@/lib/auth/sign-in-url";
import { wasReloadedUnattended } from "@/lib/session/auto-reload";
import {
  countdown,
  idlePhase,
  LAST_ACTIVITY_KEY,
  LAST_REPORT_KEY,
  LIMIT_KEY,
  parseStamp,
  REPORT_AGAIN_FOR_MS,
  shouldReport,
  SIGNED_OUT_KEY,
} from "@/lib/session/idle";

const TICK_MS = 1_000;
const RETRY_MS = 15_000;
/** The only keys that work while the dialog is open. Page shortcuts (F8 pays at the till, Ctrl+K) listen on the window, past any focus trap. */
const DIALOG_KEYS = new Set(["Tab", "Enter", " ", "Escape"]);
/** The second half of a double click on "Stay signed in" would land on the page and close an open drawer. */
const SETTLE_MS = 400;
const POINTER_EVENTS = ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick"] as const;

function readStamp(key: string): number | null {
  try {
    return parseStamp(window.localStorage.getItem(key));
  } catch {
    return null; // storage blocked: this tab then counts on its own
  }
}

function writeStamp(key: string, value: number): void {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // Storage blocked: other tabs keep their own count, and the server still enforces the limit.
  }
}

/** Any request may be the first to notice that the session is gone. The shared clock then still knows why. */
function reasonFromClock(): SignInReason | null {
  const limit = readStamp(LIMIT_KEY);
  const at = readStamp(LAST_ACTIVITY_KEY);
  return limit !== null && at !== null && idlePhase(Date.now(), at, limit).phase === "expired" ? "idle" : null;
}

/** Leaves for the sign-in page and remembers this page for afterwards. */
export function leaveForSignIn(reason: SignInReason | null = reasonFromClock()): void {
  window.location.replace(signInUrl(window.location.pathname + window.location.search, reason));
}

/**
 * Signs the browser out after inactivity, with a warning five minutes before. Only a click, a tap, a key press,
 * scrolling with the wheel or opening a page counts; timers and background checks do not. All tabs share one
 * clock, so work in one keeps the others signed in. While the warning is open only its own button (or Escape) counts,
 * so a stray tap neither keeps the session nor lands on the page underneath. The server enforces the same limit by itself.
 */
export function IdleSignOut() {
  const t = useTranslations("session");
  const [remainingMs, setRemainingMs] = useState<number | null>(null);
  const [state, setState] = useState<"running" | "ending" | "failed">("running");
  const timeoutRef = useRef<number | null>(null);
  const lastActivityRef = useRef(0);
  const lastReportRef = useRef<number | null>(null);
  const reportingRef = useRef(false);
  const reportOwedRef = useRef(false);
  const retryAtRef = useRef(0);
  const warningRef = useRef(false);
  const endingRef = useRef(false);
  const settleUntilRef = useRef(0);
  /** Last key pressed in the dialog. Kept down, it would go on repeating on the page: Enter submits forms there. */
  const dialogKeyRef = useRef<string | null>(null);
  const focusBeforeRef = useRef<Element | null>(null);

  const lastActivity = useCallback(() => Math.max(lastActivityRef.current, readStamp(LAST_ACTIVITY_KEY) ?? 0), []);

  const report = useCallback(async () => {
    if (reportingRef.current || Date.now() < retryAtRef.current) return;
    reportingRef.current = true;
    const startedAt = Date.now();
    try {
      const res = await fetch("/api/session/activity", { method: "POST", cache: "no-store" });
      if (res.status === 401) {
        const body = (await res.json()) as { idle?: boolean };
        endingRef.current = true;
        leaveForSignIn(body.idle ? "idle" : undefined);
        return;
      }
      if (!res.ok) throw new Error(`status ${res.status}`);
      const body = (await res.json()) as { idleTimeoutSeconds: number };
      timeoutRef.current = body.idleTimeoutSeconds * 1000;
      writeStamp(LIMIT_KEY, timeoutRef.current);
      reportOwedRef.current = false;
      lastReportRef.current = startedAt;
      writeStamp(LAST_REPORT_KEY, startedAt);
    } catch (err) {
      reportOwedRef.current = true;
      retryAtRef.current = Date.now() + RETRY_MS;
      console.warn("[idle] activity could not be reported", err);
    } finally {
      reportingRef.current = false;
    }
  }, []);

  const markActive = useCallback(() => {
    if (endingRef.current) return;
    const now = Date.now();
    // Back at a laptop that slept through the limit: the click must not revive the session.
    if (timeoutRef.current !== null && idlePhase(now, lastActivity(), timeoutRef.current).phase === "expired") return;
    lastActivityRef.current = now;
    writeStamp(LAST_ACTIVITY_KEY, now);
    warningRef.current = false;
    setRemainingMs(null);
    const lastReport = Math.max(lastReportRef.current ?? 0, readStamp(LAST_REPORT_KEY) ?? 0) || null;
    if (timeoutRef.current === null || shouldReport(now, lastReport)) void report();
  }, [lastActivity, report]);

  const stay = useCallback(() => {
    settleUntilRef.current = Date.now() + SETTLE_MS;
    markActive();
  }, [markActive]);

  const end = useCallback(async () => {
    endingRef.current = true;
    setState("ending");
    try {
      const res = await fetch("/api/session/idle", { method: "POST", cache: "no-store" });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const { signedOut } = (await res.json()) as { signedOut: boolean };
      if (!signedOut) {
        // Used elsewhere in the meantime. Look again in a minute instead of starting a full new period.
        lastActivityRef.current = Date.now() - (timeoutRef.current ?? 0) + 60_000;
        endingRef.current = false;
        setState("running");
        return;
      }
      leaveForSignIn("idle");
    } catch (err) {
      // Offline: keep the page covered and try again. The server ends the session on its own meanwhile.
      console.warn("[idle] sign-out request failed", err);
      retryAtRef.current = Date.now() + RETRY_MS;
      setState("failed");
    }
  }, []);

  useEffect(() => {
    const known = wasReloadedUnattended() ? { at: readStamp(LAST_ACTIVITY_KEY), limit: readStamp(LIMIT_KEY) } : null;
    if (known?.at && known.limit) {
      lastActivityRef.current = known.at;
      timeoutRef.current = known.limit;
    } else {
      // Opening a page is activity, and the answer carries the limit.
      lastActivityRef.current = Date.now();
      writeStamp(LAST_ACTIVITY_KEY, lastActivityRef.current);
      void report();
    }

    const tick = () => {
      if (endingRef.current) return;
      const timeoutMs = timeoutRef.current;
      if (reportOwedRef.current && (timeoutMs === null || Date.now() - lastActivity() < REPORT_AGAIN_FOR_MS)) void report();
      if (timeoutMs === null) return;
      const phase = idlePhase(Date.now(), lastActivity(), timeoutMs);
      if (phase.phase !== "active" && !warningRef.current) focusBeforeRef.current = document.activeElement;
      warningRef.current = phase.phase === "warning";
      if (phase.phase === "expired") void end();
      else setRemainingMs(phase.phase === "warning" ? phase.remainingMs : null);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === SIGNED_OUT_KEY && !endingRef.current) {
        endingRef.current = true;
        leaveForSignIn();
      }
    };
    const onInput = () => {
      if (!warningRef.current) markActive();
    };
    const block = (event: Event) => {
      event.stopImmediatePropagation();
      event.preventDefault();
    };
    const onKey = (event: KeyboardEvent) => {
      if (warningRef.current || endingRef.current) {
        dialogKeyRef.current = event.key;
        if (!DIALOG_KEYS.has(event.key) || event.ctrlKey || event.metaKey || event.altKey) event.stopImmediatePropagation();
      } else if (Date.now() < settleUntilRef.current || (event.repeat && event.key === dialogKeyRef.current)) {
        block(event);
      } else if (!event.repeat) {
        dialogKeyRef.current = null;
      }
    };
    const onPointer = (event: Event) => {
      if (Date.now() < settleUntilRef.current) block(event);
    };
    window.addEventListener("keydown", onKey, { capture: true });
    for (const name of POINTER_EVENTS) window.addEventListener(name, onPointer, { capture: true });
    const timer = window.setInterval(tick, TICK_MS);
    const events = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
    for (const name of events) window.addEventListener(name, onInput, { capture: true, passive: true });
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("keydown", onKey, { capture: true });
      for (const name of POINTER_EVENTS) window.removeEventListener(name, onPointer, { capture: true });
      for (const name of events) window.removeEventListener(name, onInput, { capture: true });
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [end, lastActivity, markActive, report]);

  useEffect(() => {
    if (state !== "failed") return;
    const timer = window.setTimeout(() => void end(), RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [end, state]);

  const covered = state !== "running";
  if (!covered && remainingMs === null) return null;
  return (
    // Escape means the same as the button. The layer is above drawers, dialogs and toasts, and opaque once time is up.
    <Dialog open onOpenChange={() => (covered ? undefined : stay())}>
      <DialogContent
        className="z-[71] max-w-md space-y-4 p-5"
        overlayClassName={covered ? "z-[70] bg-background" : "z-[70]"}
        role="alertdialog"
        onInteractOutside={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          // Back to the field that was being typed in, or a barcode scan goes nowhere.
          event.preventDefault();
          if (focusBeforeRef.current instanceof HTMLElement) focusBeforeRef.current.focus({ preventScroll: true });
        }}
      >
        <DialogTitle className="text-base font-semibold">
          {state === "failed" ? t("lockedTitle") : covered ? t("signingOutTitle") : t("warningTitle")}
        </DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground" aria-live="polite">
          {state === "failed" ? t("signOutFailed") : covered ? t("signingOut") : t("warningBody")}
        </DialogDescription>
        {covered ? null : (
          <>
            <p className="text-3xl font-semibold tabular-nums" role="timer">
              {countdown(remainingMs ?? 0)}
            </p>
            <p className="sr-only" role="status">
              {(remainingMs ?? 0) <= 60_000 ? t("oneMinuteLeft") : ""}
            </p>
          </>
        )}
        {state === "ending" ? null : (
          <div className="flex justify-end">
            <Button type="button" autoFocus={covered} className="min-h-11 cursor-pointer" onClick={() => (covered ? void end() : stay())}>
              {covered ? t("tryAgain") : t("staySignedIn")}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
