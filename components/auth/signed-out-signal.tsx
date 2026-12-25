"use client";

import { useEffect } from "react";

import { SIGNED_OUT_KEY } from "@/lib/session/idle";

/** The sign-in form only renders when nobody is signed in: tells the other open tabs to leave their pages too. */
export function SignedOutSignal() {
  useEffect(() => {
    try {
      window.localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()));
    } catch {
      // Storage blocked: the other tabs find out at their next request.
    }
  }, []);
  return null;
}
