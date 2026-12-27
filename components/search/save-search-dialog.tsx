"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";

import { saveSavedSearchAction } from "@/app/(dashboard)/search/actions";
import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SAVED_SEARCH_NAME_MAX, savedSearchCreateSchema, type SavedSearchCreateInput } from "@/lib/search/saved-search-schemas";
import { toSearchInput, type SearchState } from "@/lib/search/state";

import { settle } from "./settle";
import type { ListSearch } from "./use-list-search";

type Props = { search: ListSearch; state: SearchState; labels: string[]; onClose: () => void; onCloseAutoFocus: (event: Event) => void };

export function SaveSearchDialog({ search, state, labels, onClose, onCloseAutoFocus }: Props) {
  const t = useTranslations("search");
  const tErrors = useTranslations("errors");
  const router = useRouter();
  const id = useId();
  const form = useFormErrors({ groupKey: "save-search" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [isDefault, setIsDefault] = useState(false);
  const [isShared, setIsShared] = useState(false);
  // The action, the trigger and the policy check it again.
  const mayShare = search.role === "tenant_admin" || search.role === "operations_manager";

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    const input: SavedSearchCreateInput = { listKey: search.listKey, view: search.view, name, search: toSearchInput(state), isDefault, isShared: mayShare && isShared };
    if (!form.validate(savedSearchCreateSchema, input)) return;
    setBusy(true);
    const result = await settle(saveSavedSearchAction(input));
    setBusy(false);
    if (!result) return setError(tErrors("noReply"));
    if (!result.ok) {
      setError(form.report(result));
      return;
    }
    form.saved(t("saved"));
    onClose();
    router.refresh();
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="max-w-md p-5" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogTitle className="text-base font-semibold">{t("saveTitle")}</DialogTitle>
        <DialogDescription className="mt-1 text-sm text-muted-foreground">{t("saveText")}</DialogDescription>
        {labels.length ? (
          <ul className="mt-3 flex flex-wrap gap-1">
            {labels.map((label) => <li key={label} className="max-w-full truncate rounded border bg-muted px-2 py-0.5 text-xs tabular-nums">{label}</li>)}
          </ul>
        ) : null}
        <ErrorForm form={form} onSubmit={save} className="mt-4">
          <fieldset disabled={busy} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-name`}>{t("name")}</Label>
              <Input id={`${id}-name`} name="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={SAVED_SEARCH_NAME_MAX} autoComplete="off" required className="min-h-11" />
            </div>
            <Toggle label={t("useDefault")} hint={t("useDefaultHint")} checked={isDefault} onChange={setIsDefault} />
            {mayShare ? <Toggle label={t("share")} hint={t("shareHint")} checked={isShared} onChange={setIsShared} /> : null}
            {error ? <Alert variant="destructive">{error}</Alert> : null}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={onClose}>{t("cancel")}</Button>
              <Button type="submit" className="min-h-11 cursor-pointer">{t("saveButton")}</Button>
            </div>
          </fieldset>
        </ErrorForm>
      </DialogContent>
    </Dialog>
  );
}

function Toggle({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (on: boolean) => void }) {
  const id = useId();
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
      <input type="checkbox" className="size-4 cursor-pointer" checked={checked} onChange={(e) => onChange(e.target.checked)} aria-describedby={id} aria-label={label} />
      <span>
        <span className="block font-medium">{label}</span>
        <span id={id} className="block text-xs text-muted-foreground">{hint}</span>
      </span>
    </label>
  );
}
