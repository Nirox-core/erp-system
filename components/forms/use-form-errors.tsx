"use client";

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type InputEvent } from "react";

import { useActionMessage } from "@/components/settings/use-action-message";
import { useFieldMessages, useNamedFieldMessage } from "@/components/settings/use-field-messages";
import { Alert } from "@/components/ui/alert";
import { ClearErrorsContext, FieldErrorContext, FieldMessage } from "@/components/ui/field-slot";
import { dismissToastErrors, toastError, toastErrors, toastSuccess } from "@/components/ui/toaster";
import type { ActionFailure } from "@/lib/db/errors";
import { fieldLabel, fieldRow, recheckErrors, schemaErrors, serverErrors, type FieldErrors, type FormSchema } from "@/lib/forms/field-errors";

type Labels = Readonly<Record<string, string>>;
type Options = {
  /** Names the form: a new Save replaces its earlier pop-ups. */
  groupKey: string;
  /**
   * Validated path -> label ("name", "buyer.name", "lines.*.quantity"). Needed only for fields without a labelled control
   * of that `name` / `data-field`; the others are called what their label on the screen says.
   */
  labels?: Labels;
  /** Own sentence for a field and code where the shared one is too general. */
  sentence?: (field: string, code: string) => string | null;
};

export type FormErrors = {
  errors: FieldErrors;
  /** Validates in the browser with the server's schema; false = the errors are on screen. */
  validate: (schema: FormSchema, input: unknown) => boolean;
  /** Shows what a refusal says about fields; returns the message the form must show itself, or null. */
  fail: (failure: ActionFailure, message?: (failure: ActionFailure) => string) => string | null;
  /** The same, and a message that is not about a field pops up as well. */
  report: (failure: ActionFailure, message?: (failure: ActionFailure) => string) => string | null;
  /** Pops up a message that is not about one field and returns it, for the form to show as well. */
  say: (message: string) => string;
  /** Errors the form found by itself: path -> code. */
  show: (errors: Record<string, string>) => void;
  /** Drops the errors of these fields (and of their rows), or all of them. */
  clear: (...fields: string[]) => void;
  edited: (field: string, value: string | boolean) => void;
  saved: (message?: string) => void;
  messages: (field: string) => string[] | undefined;
  /** Callback ref of the <form>. */
  attach: (form: HTMLFormElement | null) => void;
  /** Fields without a place of their own in the form, as "label: message". */
  unplaced: string[];
};

const FOCUS_TRIES = 60;
const NO_LABELS: Labels = {};

const controls = (form: HTMLFormElement | null) => (form ? [...form.querySelectorAll<HTMLElement>("[data-field], [name]")] : []);
const fieldOf = (el: HTMLElement) => el.dataset.field ?? el.getAttribute("name");

/** What the form calls this field on the screen. */
function screenLabel(form: HTMLFormElement | null, field: string): string | null {
  for (const el of controls(form)) {
    if (fieldOf(el) !== field) continue;
    const label = (el as HTMLInputElement).labels?.[0]?.cloneNode(true) as HTMLElement | undefined;
    // A label can wrap its control: leave out the options and an earlier error.
    label?.querySelectorAll("select, textarea, [data-field-error]").forEach((child) => child.remove());
    const text = label?.textContent?.trim() || el.getAttribute("aria-label");
    if (text?.trim()) return text.trim();
  }
  return null;
}

export function useFormErrors({ groupKey, labels = NO_LABELS, sentence }: Options): FormErrors {
  const tErrors = useTranslations("errors");
  const tCommon = useTranslations("common");
  const generalMessage = useActionMessage();
  const sentences = useFieldMessages();
  const named = useNamedFieldMessage();
  const formRef = useRef<HTMLFormElement | null>(null);
  const attach = useCallback((form: HTMLFormElement | null) => {
    formRef.current = form;
  }, []);
  const last = useRef<{ schema: FormSchema | null; input: unknown }>({ schema: null, input: null });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [unplacedTexts, setUnplaced] = useState<{ field: string; text: string }[]>([]);
  /** Counts the saves that found errors: each one moves the focus once. */
  const [attempt, setAttempt] = useState(0);

  const nameOf = useCallback(
    (field: string): string | null => {
      const own = labels[field] ? null : screenLabel(formRef.current, field);
      const found = own ? { label: own, row: fieldRow(field) } : fieldLabel(labels, field);
      if (!found) return null;
      return found.row === null ? found.label : tErrors("fieldRow", { field: found.label, row: found.row });
    },
    [labels, tErrors]
  );
  const namedMessage = useCallback(
    (field: string, code: string) => {
      const name = nameOf(field);
      if (!name) return tErrors("invalid_input", { detail: "" });
      const own = sentence?.(field, code);
      return own ? tErrors("namedOther", { field: name, message: own }) : named(name, code);
    },
    [sentence, nameOf, named, tErrors]
  );

  const publish = useCallback(
    (all: FieldErrors, general: string | null = null) => {
      // A row says it once: "expiry date" of a row that only offers a batch picker has no control of its own.
      const onScreen = new Set(controls(formRef.current).map(fieldOf));
      const row = (field: string) => /^(.*\.\d+\.)[^.]+$/.exec(field)?.[1];
      const hasOwnLabel = (field: string) => Boolean(labels[field] ?? labels[field.replace(/\.\d+(?=\.)/g, ".*")]);
      const next = Object.fromEntries(
        Object.entries(all).filter(([field]) => onScreen.has(field) || hasOwnLabel(field) || !row(field) || !Object.keys(all).some((other) => row(other) === row(field) && onScreen.has(other)))
      );
      setErrors(next);
      setUnplaced([]);
      setAttempt((n) => n + 1);
      // One pop-up per field, in the order on the screen; fields without a control come last.
      const order = controls(formRef.current).map(fieldOf);
      const rank = (field: string) => (order.includes(field) ? order.indexOf(field) : order.length);
      const fields = Object.keys(next).sort((a, b) => rank(a) - rank(b));
      toastErrors([...new Set([...fields.map((field) => namedMessage(field, next[field]![0]!)), ...(general ? [general] : [])])], { groupKey });
    },
    [namedMessage, labels, groupKey]
  );

  const clear = useCallback((...fields: string[]) => {
    setErrors((current) => {
      if (fields.length === 0) return Object.keys(current).length ? {} : current;
      const kept = Object.entries(current).filter(([key]) => !fields.some((f) => key === f || key.startsWith(`${f}.`)));
      return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
    });
    if (fields.length === 0) dismissToastErrors(groupKey);
  }, [groupKey]);

  const validate = useCallback(
    (schema: FormSchema, input: unknown) => {
      last.current = { schema, input };
      const found = schemaErrors(schema, input);
      if (Object.keys(found).length === 0) {
        clear();
        return true;
      }
      publish(found);
      return false;
    },
    [clear, publish]
  );

  const refuse = useCallback(
    (failure: ActionFailure, message: (failure: ActionFailure) => string, popUp: boolean) => {
      const isKnown = (field: string) => nameOf(field) !== null;
      const found = serverErrors(failure.fieldErrors, isKnown);
      const known = Object.keys(found).filter(isKnown);
      // Something the form has no name for is never dropped: the general message says it.
      const text = known.length > 0 && known.length === Object.keys(found).length ? null : message(failure);
      // One batch: a second one of the same form would replace the first.
      if (known.length > 0) publish(Object.fromEntries(known.map((field) => [field, found[field]!])), popUp ? text : null);
      else if (popUp && text) toastError(text, { groupKey });
      return text;
    },
    [groupKey, nameOf, publish]
  );
  const fail = useCallback((failure: ActionFailure, message = generalMessage) => refuse(failure, message, false), [generalMessage, refuse]);
  const report = useCallback((failure: ActionFailure, message = generalMessage) => refuse(failure, message, true), [generalMessage, refuse]);

  const say = useCallback(
    (text: string) => {
      toastError(text, { groupKey });
      return text;
    },
    [groupKey]
  );
  const show = useCallback((own: Record<string, string>) => publish(Object.fromEntries(Object.entries(own).map(([field, code]) => [field, [code]]))), [publish]);

  const edited = useCallback(
    (field: string, value: string | boolean) => {
      if (Object.keys(errors).length === 0) return;
      const next = recheckErrors({ ...last.current, errors, field, raw: value });
      last.current = { ...last.current, input: next.input };
      setErrors(next.errors);
    },
    [errors]
  );

  const saved = useCallback(
    (message?: string) => {
      setErrors({});
      toastSuccess(message ?? tCommon("savedShort"), { groupKey });
    },
    [groupKey, tCommon]
  );

  const messages = useCallback(
    (field: string) => {
      const codes = errors[field];
      return codes?.length ? [...new Set(codes.map((code) => sentence?.(field, code) ?? sentences([code])![0]!))] : undefined;
    },
    [errors, sentence, sentences]
  );

  // After the errors are drawn: list the ones without a place, then go to the first wrong field. While a save is still
  // ending, the fields are disabled and cannot take the focus yet, so this waits for them.
  const errorsRef = useRef(errors);
  const namedRef = useRef(namedMessage);
  useEffect(() => {
    errorsRef.current = errors;
    namedRef.current = namedMessage;
  }, [errors, namedMessage]);
  useEffect(() => {
    if (attempt === 0) return;
    let frame = 0;
    let tries = 0;
    const look = () => {
      const form = formRef.current;
      if (!form) return;
      if (tries === 0) {
        const placed = new Set([...form.querySelectorAll<HTMLElement>("[data-field-error]")].map((el) => el.dataset.fieldError));
        setUnplaced(
          Object.entries(errorsRef.current)
            .filter(([field]) => !placed.has(field))
            .map(([field, codes]) => ({ field, text: namedRef.current(field, codes[0]!) }))
        );
      }
      const target = [...form.querySelectorAll<HTMLElement>("[aria-invalid='true'], [data-field-error], [data-form-unplaced]")].find((el) => el.getClientRects().length > 0);
      if ((!target || target.matches(":disabled")) && ++tries < FOCUS_TRIES) {
        frame = requestAnimationFrame(look);
        return;
      }
      if (!target) return;
      if (!target.matches("input, select, textarea, button, [tabindex]")) target.tabIndex = -1;
      target.scrollIntoView({ block: "center" });
      target.focus({ preventScroll: true });
    };
    frame = requestAnimationFrame(look);
    return () => cancelAnimationFrame(frame);
  }, [attempt]);

  useEffect(() => () => dismissToastErrors(groupKey), [groupKey]);

  const unplaced = useMemo(() => [...new Set(unplacedTexts.filter(({ field }) => errors[field]).map(({ text }) => text))], [unplacedTexts, errors]);

  return { errors, validate, fail, report, say, show, clear, edited, saved, messages, attach, unplaced };
}

/** Error of a field that is not a plain Input / Textarea / NativeSelect (a list, a picker, a checkbox). */
export function FormFieldError({ form, name, id }: { form: FormErrors; name: string; id?: string }) {
  const messages = form.messages(name);
  return messages ? <FieldMessage id={id} field={name} messages={messages} /> : null;
}

/** aria props of a control wired by hand; its message is a <FormFieldError> with the same id. */
export function invalidProps(form: FormErrors, name: string, id: string, describedBy?: string): { "aria-invalid"?: true; "aria-describedby"?: string } {
  return form.messages(name) ? { "aria-invalid": true, "aria-describedby": [describedBy, id].filter(Boolean).join(" ") } : { "aria-describedby": describedBy };
}

/** A <form> whose inputs show their errors by `name` / `data-field`; errors without an input are listed on top. */
export function ErrorForm({ form, onInput, onAttach, children, ...props }: Omit<ComponentProps<"form">, "ref"> & { form: FormErrors; /** The <form> element, for a screen that reads it outside of submit. */ onAttach?: (form: HTMLFormElement | null) => void }) {
  const { attach, unplaced, messages, edited, clear } = form;
  const setElement = useCallback(
    (element: HTMLFormElement | null) => {
      attach(element);
      onAttach?.(element);
    },
    [attach, onAttach]
  );
  function handleInput(event: InputEvent<HTMLFormElement>) {
    onInput?.(event);
    const target = event.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement)) return;
    const field = target.dataset.field ?? target.name;
    if (field) edited(field, target instanceof HTMLInputElement && target.type === "checkbox" ? target.checked : target.value);
  }
  return (
    <ClearErrorsContext.Provider value={clear}>
    <FieldErrorContext.Provider value={messages}>
      <form noValidate {...props} ref={setElement} onInput={handleInput}>
        {unplaced.length > 0 ? (
          <Alert variant="destructive" role="group" className="mb-3" data-form-unplaced>
            <ul className="space-y-1">
              {unplaced.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          </Alert>
        ) : null}
        {children}
      </form>
    </FieldErrorContext.Provider>
    </ClearErrorsContext.Provider>
  );
}
