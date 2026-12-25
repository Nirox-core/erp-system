"use client";

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { signInUrl, type SignInReason } from "@/lib/auth/sign-in-url";
import {
  countdown,
  idlePhase,
  LAST_ACTIVITY_KEY,
  LAST_REPORT_KEY,
  parseStamp,
  shouldReport,
  SIGNED_OUT_KEY,
} from "@/lib/session/idle";

const TICK_MS = 1_000;
const RETRY_MS = 15_000;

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

/** Leaves for the sign-in page and remembers this page for afterwards. */
export function leaveForSignIn(reason: SignInReason | null = null): void {
  window.location.replace(signInUrl(window.location.pathname + window.location.search, reason));
}

/**
 * Signs the browser out after inactivity, with a warning five minutes before. Only a click, a tap, a key press,
 * scrolling with the wheel or opening a page counts; timers and background checks do not. All tabs share one
 * clock, so work in one keeps the others signed in. The server enforces the same limit by itself.
 */
export function IdleSignOut() {
  const t = useTranslations("session");
  const [remainingMs, setRemainingMs] = useState<number | null>(null);
  const [state, setState] = useState<"running" | "ending" | "failed">("running");
  const timeoutRef = useRef<number | null>(null);
  const lastActivityRef = useRef(0);
  const lastReportRef = useRef<number | null>(null);
  const reportingRef = useRef(false);
  const retryAtRef = useRef(0);
  const endingRef = useRef(false);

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
        leaveForSignIn(body.idle ? "idle" : null);
        return;
      }
      if (!res.ok) throw new Error(`status ${res.status}`);
      const body = (await res.json()) as { idleTimeoutSeconds: number };
      timeoutRef.current = body.idleTimeoutSeconds * 1000;
      lastReportRef.current = startedAt;
      writeStamp(LAST_REPORT_KEY, startedAt);
    } catch (err) {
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
    setRemainingMs(null);
    const lastReport = Math.max(lastReportRef.current ?? 0, readStamp(LAST_REPORT_KEY) ?? 0) || null;
    if (timeoutRef.current === null || shouldReport(now, lastReport)) void report();
  }, [lastActivity, report]);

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
    // Opening a page is activity, and the answer carries the limit.
    lastActivityRef.current = Date.now();
    writeStamp(LAST_ACTIVITY_KEY, lastActivityRef.current);
    void report();

    const tick = () => {
      const timeoutMs = timeoutRef.current;
      if (timeoutMs === null || endingRef.current) return;
      const phase = idlePhase(Date.now(), lastActivity(), timeoutMs);
      if (phase.phase === "expired") void end();
      else setRemainingMs(phase.phase === "warning" ? phase.remainingMs : null);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === SIGNED_OUT_KEY && !endingRef.current) {
        endingRef.current = true;
        leaveForSignIn();
      }
    };
    const timer = window.setInterval(tick, TICK_MS);
    const events = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
    for (const name of events) window.addEventListener(name, markActive, { capture: true, passive: true });
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      for (const name of events) window.removeEventListener(name, markActive, { capture: true });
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
    // Any click or key press keeps the session, so closing the dialog means the same as the button.
    <Dialog open onOpenChange={() => markActive()}>
      {covered ? <div aria-hidden="true" className="fixed inset-0 z-50 bg-background" /> : null}
      <DialogContent className="max-w-md space-y-4 p-5" role="alertdialog">
        <DialogTitle className="text-base font-semibold">{covered ? t("signedOutTitle") : t("warningTitle")}</DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">
          {state === "failed" ? t("signOutFailed") : covered ? t("signingOut") : t("warningBody")}
        </DialogDescription>
        {covered ? null : (
          <p className="text-3xl font-semibold tabular-nums" role="timer">
            {countdown(remainingMs ?? 0)}
          </p>
        )}
        {state === "ending" ? null : (
          <div className="flex justify-end">
            <Button type="button" className="min-h-11 cursor-pointer" onClick={() => (covered ? void end() : markActive())}>
              {covered ? t("tryAgain") : t("staySignedIn")}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
