"use client";

import Link from "next/link";
import { useActionState } from "react";
import { useTranslations } from "next-intl";

import { signInAction, signUpAction, type AuthFormState } from "@/app/(auth)/actions";
import { ResendConfirmation } from "@/components/auth/resend-confirmation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

function FieldError({ id, message }: { id: string; message: string | null }) {
  if (!message) return null;
  return (
    <p id={id} className="text-xs text-destructive">
      {message}
    </p>
  );
}

/** aria-describedby only references elements that are actually rendered. */
function describedBy(...ids: (string | false | null | undefined)[]): string | undefined {
  const list = ids.filter(Boolean).join(" ");
  return list || undefined;
}

export function SignInForm({ next }: { next: string | null }) {
  const t = useTranslations("auth");
  const [state, action, pending] = useActionState<AuthFormState, FormData>(signInAction, {});
  const emailError = state.fieldErrors?.email ? t("emailInvalid") : null;
  const passwordError = state.fieldErrors?.password ? t("passwordRequired") : null;
  return (
    // `key` remounts the inputs with the echoed values after each attempt (React 19 resets forms).
    <form key={JSON.stringify(state)} action={action} className="space-y-4" noValidate>
      {next ? <input type="hidden" name="next" value={next} /> : null}
      {state.error ? (
        <Alert variant="destructive">
          {state.retryAfterSeconds ? t("rate_limited_wait", { minutes: Math.ceil(state.retryAfterSeconds / 60) }) : t(state.error)}
        </Alert>
      ) : null}
      {state.error === "email_not_confirmed" && state.values?.email ? <ResendConfirmation email={state.values.email} /> : null}
      <div className="space-y-1.5">
        <Label htmlFor="email">{t("email")}</Label>
        <Input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          inputMode="email"
          required
          defaultValue={state.values?.email ?? ""}
          autoFocus={Boolean(emailError)}
          className="min-h-11"
          aria-invalid={Boolean(emailError) || undefined}
          aria-describedby={describedBy(emailError && "email-error")}
        />
        <FieldError id="email-error" message={emailError} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="password">{t("password")}</Label>
        <Input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          // The form is new after a refusal; without this the keyboard position is lost.
          autoFocus={Boolean(state.error) && !emailError}
          className="min-h-11"
          aria-invalid={Boolean(passwordError) || undefined}
          aria-describedby={describedBy(passwordError && "password-error")}
        />
        <FieldError id="password-error" message={passwordError} />
        <Link
          href="/forgot-password"
          className="-mb-2 inline-flex min-h-11 items-center text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          {t("forgotPassword")}
        </Link>
      </div>
      <Button type="submit" className="min-h-11 w-full cursor-pointer" disabled={pending}>
        {pending ? t("signingIn") : t("signIn")}
      </Button>
      <p className="text-center text-sm text-muted-foreground">
        {t("noAccount")}{" "}
        <Link href="/sign-up" className="inline-flex min-h-11 items-center font-medium text-foreground underline-offset-4 hover:underline">
          {t("createAccount")}
        </Link>
      </p>
    </form>
  );
}

export function SignUpForm() {
  const t = useTranslations("auth");
  const [state, action, pending] = useActionState<AuthFormState, FormData>(signUpAction, {});
  const nameError = state.fieldErrors?.fullName ? t("fullNameInvalid") : null;
  const emailError = state.fieldErrors?.email ? t("emailInvalid") : null;
  const passwordInvalid = Boolean(state.fieldErrors?.password);
  return (
    <form key={JSON.stringify(state)} action={action} className="space-y-4" noValidate>
      {state.error ? <Alert variant="destructive">{t(state.error)}</Alert> : null}
      {state.info ? <Alert variant="success">{t(state.info)}</Alert> : null}
      {state.info === "check_email" && state.values?.email ? <ResendConfirmation email={state.values.email} /> : null}
      <div className="space-y-1.5">
        <Label htmlFor="fullName">{t("fullName")}</Label>
        <Input
          id="fullName"
          name="fullName"
          autoComplete="name"
          required
          defaultValue={state.values?.fullName ?? ""}
          className="min-h-11"
          aria-invalid={Boolean(nameError) || undefined}
          aria-describedby={describedBy(nameError && "fullName-error")}
        />
        <FieldError id="fullName-error" message={nameError} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="email">{t("email")}</Label>
        <Input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          inputMode="email"
          required
          defaultValue={state.values?.email ?? ""}
          className="min-h-11"
          aria-invalid={Boolean(emailError) || undefined}
          aria-describedby={describedBy(emailError && "email-error")}
        />
        <FieldError id="email-error" message={emailError} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="password">{t("password")}</Label>
        <Input
          id="password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          minLength={10}
          className="min-h-11"
          aria-describedby="password-hint"
          aria-invalid={passwordInvalid || undefined}
        />
        <p id="password-hint" className={passwordInvalid ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
          {t("passwordHint")}
        </p>
      </div>
      <Button type="submit" className="min-h-11 w-full cursor-pointer" disabled={pending}>
        {pending ? t("signingUp") : t("signUp")}
      </Button>
      <p className="text-center text-sm text-muted-foreground">
        {t("haveAccount")}{" "}
        <Link href="/sign-in" className="inline-flex min-h-11 items-center font-medium text-foreground underline-offset-4 hover:underline">
          {t("signIn")}
        </Link>
      </p>
    </form>
  );
}
