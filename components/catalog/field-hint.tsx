"use client";

export function FieldError({ id, messages, field }: { id: string; messages?: string[]; /** The validated path, inside an <ErrorForm>. */ field?: string }) {
  if (!messages?.length) return null;
  return (
    <p id={id} className="text-xs text-destructive" role={field ? undefined : "alert"} data-field-error={field}>
      {messages.join(" ")}
    </p>
  );
}