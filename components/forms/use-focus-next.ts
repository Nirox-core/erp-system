"use client";

import { useCallback, useEffect, useRef } from "react";

/**
 * Moves the focus to an element that is not on the screen, or not enabled, yet: the field a button opens, or that button again
 * once its form is gone. Returns `focusNext(id)`.
 */
export function useFocusNext(): (id: string) => void {
  const wanted = useRef<string | null>(null);
  // After every render: the element may take more than one to appear.
  useEffect(() => {
    const element = wanted.current ? document.getElementById(wanted.current) : null;
    if (!element || element.matches(":disabled")) return;
    wanted.current = null;
    element.focus();
    if (element instanceof HTMLInputElement) element.select();
  });
  return useCallback((id: string) => void (wanted.current = id), []);
}
