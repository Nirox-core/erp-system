"use client";

import { Search } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";

const TYPING_PAUSE_MS = 300;

/** The search line of a list that has no filters to offer: the same look and typing as SearchPanel, without the panel. */
export function QuickSearch({ label, placeholder = label, value, onSearch }: { label: string; placeholder?: string; value: string; onSearch: (value: string, options: { replace: boolean }) => void }) {
  const t = useTranslations("search");
  const [draft, setDraft] = useState<string | null>(null);
  /** Sent, and not answered yet: shown until the list arrives. */
  const [sent, setSent] = useState<string | null>(null);
  const [answered, setAnswered] = useState(value);
  if (answered !== value) {
    setAnswered(value);
    setSent(null);
  }
  /** One step of the Back button for one go at typing. */
  const stepMade = useRef(false);
  const waiting = draft !== null && draft.trim() !== (sent ?? value);
  const send = useCallback(
    (text: string) => {
      setSent(text);
      onSearch(text, { replace: stepMade.current });
      stepMade.current = true;
    },
    [onSearch]
  );
  useEffect(() => {
    if (!waiting || draft === null) return;
    const timer = setTimeout(() => send(draft.trim()), TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [waiting, draft, send]);
  useEffect(() => {
    // Back and Forward show their own search text, also while the box has the focus.
    const reset = () => {
      setDraft(null);
      setSent(null);
    };
    window.addEventListener("popstate", reset);
    return () => window.removeEventListener("popstate", reset);
  }, []);

  return (
    <form
      role="search"
      aria-label={t("label")}
      className="flex h-11 w-full min-w-0 items-center rounded-md border bg-background shadow-sm focus-within:ring-1 focus-within:ring-ring"
      onSubmit={(e) => {
        e.preventDefault();
        if (waiting && draft !== null) send(draft.trim());
        e.currentTarget.querySelector("input")?.select();
      }}
    >
      <Search aria-hidden="true" className="mx-3 size-4 shrink-0 text-muted-foreground" />
      <input
        type="text" inputMode="search" enterKeyHint="search" autoComplete="off" spellCheck={false} maxLength={200} aria-label={label} placeholder={placeholder}
        className="h-full min-w-0 flex-1 bg-transparent pr-3 text-field text-foreground outline-none placeholder:text-muted-foreground"
        value={draft ?? sent ?? value} onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (waiting && draft !== null) send(draft.trim());
          setDraft(null);
          stepMade.current = false;
        }}
      />
    </form>
  );
}
