"use client";

import { Check, Circle, Loader2 } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState, type ComponentProps, type HTMLAttributes, type ReactNode } from "react";
import { useFormStatus } from "react-dom";

import type { FormFailure } from "@/components/account/use-account-form";
import { Alert } from "@/components/ui/alert";
import { Button, type ButtonProps } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PASSWORD_MIN_LENGTH, passwordRules } from "@/lib/auth/password-policy";
import { cn } from "@/lib/utils";

/** First line of a step that replaced another one: takes the focus, which was on something that is gone, and is read out. */
export function StepText({ focus = true, ...props }: HTMLAttributes<HTMLParagraphElement> & { focus?: boolean }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  return <p {...props} ref={ref} tabIndex={-1} className={cn("outline-none", props.className)} />;
}

/** The refusal of a form. Fields that say what is wrong themselves do not need it twice. */
export function FailureAlert({ failure, children }: { failure: FormFailure | null; children?: ReactNode }) {
  const t = useTranslations("account");
  if (!failure || Object.keys(failure.fields).length > 0) return null;
  return (
    <Alert variant="destructive" tabIndex={-1} className="space-y-2">
      <p>{failure.message}</p>
      {failure.code === "session_invalid" ? (
        <Link href="/sign-in" className="inline-flex min-h-11 items-center font-medium underline underline-offset-4">
          {t("signInAgain")}
        </Link>
      ) : null}
      {children}
    </Alert>
  );
}

type FieldProps = Omit<ComponentProps<typeof Input>, "id" | "name"> & {
  name: string;
  label: string;
  hint?: string;
  failure: FormFailure | null;
  /** More about the field, read out with it. */
  children?: ReactNode;
};

export function Field({ name, label, hint, failure, children, className, ...input }: FieldProps) {
  const id = useId();
  const errors = failure?.fields[name] ?? [];
  const described = [errors.length > 0 && `${id}-error`, hint && `${id}-hint`, children && `${id}-more`].filter(Boolean).join(" ");
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        name={name}
        required
        className={cn("min-h-11", className)}
        aria-invalid={errors.length > 0 || undefined}
        aria-describedby={described || undefined}
        {...input}
      />
      {errors.length > 0 ? (
        <p id={`${id}-error`} className="text-xs text-destructive">
          {errors.join(" ")}
        </p>
      ) : null}
      {hint ? (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
      {children ? <div id={`${id}-more`}>{children}</div> : null}
    </div>
  );
}

export function CurrentPasswordField({ failure, autoFocus }: { failure: FormFailure | null; autoFocus?: boolean }) {
  const t = useTranslations("account.password");
  return <Field name="currentPassword" label={t("current")} type="password" autoComplete="current-password" maxLength={200} autoFocus={autoFocus} failure={failure} />;
}

export function CodeField({ failure, autoFocus }: { failure: FormFailure | null; autoFocus?: boolean }) {
  const t = useTranslations("account.code");
  return (
    <Field
      name="code"
      label={t("label")}
      hint={t("hint")}
      type="text"
      inputMode="numeric"
      autoComplete="one-time-code"
      maxLength={9}
      autoFocus={autoFocus}
      failure={failure}
      className="font-mono text-base tracking-widest tabular-nums md:text-base"
    />
  );
}

/** New password twice, with the rules ticked off while typing. The server checks the same rules. */
export function NewPasswordFields({ failure }: { failure: FormFailure | null }) {
  const t = useTranslations("account.password");
  const [typed, setTyped] = useState("");
  const rules = passwordRules(typed);
  const list = [
    { met: rules.length, label: t("ruleLength", { min: PASSWORD_MIN_LENGTH }) },
    { met: rules.letters, label: t("ruleCase") },
    { met: rules.mix, label: t("ruleMix") },
  ];
  return (
    <>
      <Field
        name="newPassword"
        label={t("new")}
        type="password"
        autoComplete="new-password"
        maxLength={200}
        failure={failure}
        onChange={(e) => setTyped(e.target.value)}
      >
        <div className="pt-1 text-xs text-muted-foreground">
          <p>{t("rules")}</p>
          <ul className="mt-1 space-y-1">
            {list.map(({ met, label }) => (
              <li key={label} className={cn("flex items-center gap-1.5 tabular-nums", met && "text-emerald-700 dark:text-emerald-400")}>
                {met ? <Check className="size-3.5 shrink-0" aria-hidden="true" /> : <Circle className="size-3.5 shrink-0" aria-hidden="true" />}
                {label}
                <span className="sr-only">({met ? t("met") : t("notMet")})</span>
              </li>
            ))}
          </ul>
        </div>
      </Field>
      <Field name="confirmPassword" label={t("confirm")} type="password" autoComplete="new-password" maxLength={200} failure={failure} />
    </>
  );
}

export function SubmitButton({ pending, label, pendingLabel, className, ...props }: ButtonProps & { pending: boolean; label: string; pendingLabel: string }) {
  return (
    <Button type="submit" className={cn("min-h-11 cursor-pointer", className)} disabled={pending} {...props}>
      {pending ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
      {pending ? pendingLabel : label}
    </Button>
  );
}

/** Submit button for a form whose action runs on the server. */
export function PendingButton({ label, pendingLabel, variant, className }: { label: string; pendingLabel?: string; variant?: "outline"; className?: string }) {
  const { pending } = useFormStatus();
  return <SubmitButton pending={pending} label={label} pendingLabel={pendingLabel ?? label} variant={variant} className={className} />;
}
