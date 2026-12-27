"use client";

import { createContext, useContext, useEffect, useId, useRef, type ReactNode } from "react";

/** The sentences to show under a field of the surrounding form; provided by <ErrorForm>. */
export const FieldErrorContext = createContext<((field: string) => string[] | undefined) | null>(null);

/** Drops the errors of these fields of the surrounding form; provided by <ErrorForm>. */
export const ClearErrorsContext = createContext<((...fields: string[]) => void) | null>(null);

/**
 * Row errors are kept by position in what was sent. When other rows are sent than before (`sentRows` names them), a position
 * means another row, so the errors of `field` go until the next Save.
 */
export function useClearOnRowChange(clear: ((...fields: string[]) => void) | null, field: string, sentRows: string): void {
  const before = useRef(sentRows);
  useEffect(() => {
    if (before.current === sentRows) return;
    before.current = sentRows;
    clear?.(field);
  }, [clear, field, sentRows]);
}

type SlotProps = { id?: string; name?: string; "data-field"?: string; "aria-invalid"?: unknown; "aria-describedby"?: string };

/**
 * Inside an <ErrorForm>, an input with a `name` (or `data-field`, when the validated path differs) turns red and carries its
 * message by itself. An input that sets `aria-invalid` is wired by hand and left alone.
 */
export function useFieldSlot(props: SlotProps): { aria: { "aria-invalid"?: true; "aria-describedby"?: string }; error: ReactNode } {
  const messagesOf = useContext(FieldErrorContext);
  const autoId = useId();
  const field = props["data-field"] ?? props.name;
  const messages = messagesOf && field && props["aria-invalid"] === undefined ? messagesOf(field) : undefined;
  if (!field || !messages?.length) return { aria: {}, error: null };
  const id = `${props.id ?? autoId}-error`;
  return {
    aria: { "aria-invalid": true, "aria-describedby": [props["aria-describedby"], id].filter(Boolean).join(" ") },
    error: <FieldMessage id={id} field={field} messages={messages} />,
  };
}

/** Not a live region: the pop-up announces the error, and the field reads this text when it gets the focus. */
export function FieldMessage({ id, field, messages }: { id?: string; field: string; messages: string[] }) {
  return (
    <p id={id} data-field-error={field} className="text-xs tabular-nums text-destructive">
      {messages.join(" ")}
    </p>
  );
}
