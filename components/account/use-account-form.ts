"use client";

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState, useTransition, type FormEvent } from "react";

import type { ActionFailure } from "@/lib/db/errors";

const PROBLEMS = [
  "password_too_short",
  "password_too_long",
  "password_needs_mix",
  "password_mismatch",
  "password_same",
  "password_weak",
  "password_required",
  "password_incorrect",
  "code_format",
  "code_incorrect",
  "email_invalid",
] as const;
type Problem = (typeof PROBLEMS)[number];
const isProblem = (key: string): key is Problem => (PROBLEMS as readonly string[]).includes(key);

export type FormFailure = { message: string; fields: Record<string, string[]>; code: ActionFailure["error"] | "noReply" };

/** Turns a refusal from the account actions into text: one message, and one list per field. */
export function useActionFailureText() {
  const t = useTranslations("account");
  const tErrors = useTranslations("errors");
  return useCallback(
    (failure: ActionFailure): FormFailure => {
      const message = failure.error === "rate_limited" ? t("rateLimited") : tErrors(failure.error, { detail: "" });
      const say = (key: string) => (failure.error === "recovery_code_invalid" ? message : t(`problems.${isProblem(key) ? key : "other"}`));
      const fields = Object.entries(failure.fieldErrors ?? {}).map(([field, keys]) => [field, [...new Set((keys ?? []).map(say))]] as [string, string[]]);
      return { code: failure.error, message, fields: Object.fromEntries(fields) };
    },
    [t, tErrors]
  );
}

/**
 * State of one form that calls an account action. `submit` returns the refusal, or null after a success. The form keeps what
 * was typed when it is refused, and focus moves to the first problem. Passwords and codes never reach the address bar:
 * a submit before the page is ready is replayed by React through `action`.
 */
export function useAccountForm(submit: (data: FormData, form: HTMLFormElement | null) => Promise<ActionFailure | null>) {
  const tErrors = useTranslations("errors");
  const toText = useActionFailureText();
  const formRef = useRef<HTMLFormElement>(null);
  const busy = useRef(false);
  const [pending, startTransition] = useTransition();
  const [failure, setFailure] = useState<FormFailure | null>(null);

  function run(data: FormData) {
    if (busy.current) return;
    busy.current = true;
    startTransition(async () => {
      try {
        const refused = await submit(data, formRef.current);
        startTransition(() => setFailure(refused ? toText(refused) : null));
      } catch (err) {
        console.warn("[account] no answer from the server", err);
        startTransition(() => setFailure({ code: "noReply", message: tErrors("noReply"), fields: {} }));
      } finally {
        busy.current = false;
      }
    });
  }

  useEffect(() => {
    if (!failure || pending) return;
    const form = formRef.current;
    (form?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? form?.querySelector<HTMLElement>('[role="alert"]'))?.focus();
  }, [failure, pending]);

  return {
    pending,
    failure,
    formProps: {
      ref: formRef,
      action: run,
      noValidate: true,
      onSubmit: (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        run(new FormData(event.currentTarget));
      },
    },
  };
}

export const text = (data: FormData, name: string): string => {
  const value = data.get(name);
  return typeof value === "string" ? value : "";
};
