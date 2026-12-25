"use client";

import { ExternalLink, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { archiveManualStoreAction, createManualStoreAction, updateManualStoreAction } from "@/app/(dashboard)/integrations/store-actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { formatNumber } from "@/lib/format";
import type { ManualStoreDTO } from "@/lib/marketplace/store-dto";

export function StoresWorkbench({ stores, canManage }: { stores: ManualStoreDTO[]; canManage: boolean }) {
  const t = useTranslations("stores");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const locale = useLocale();
  const router = useRouter();
  const [editing, setEditing] = useState<ManualStoreDTO | "new" | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function open(target: ManualStoreDTO | "new") {
    setFormError(null);
    setNotice(null);
    setError(null);
    setEditing(target);
  }

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!editing) return;
    const fd = new FormData(e.currentTarget);
    const values = { name: String(fd.get("name") ?? ""), url: String(fd.get("url") ?? "") };
    setFormError(null);
    startTransition(async () => {
      const res =
        editing === "new"
          ? await createManualStoreAction(values)
          : await updateManualStoreAction({ ...values, storeId: editing.id, expectedUpdatedAt: editing.updatedAt });
      if (!res.ok) {
        setFormError(
          res.error === "duplicate" ? t("nameTaken") : res.fieldErrors?.url ? t("urlInvalid") : res.fieldErrors?.name ? t("nameInvalid") : message(res)
        );
        return;
      }
      setEditing(null);
      setNotice(t("saved"));
      router.refresh();
    });
  }

  function setArchived(store: ManualStoreDTO, archived: boolean) {
    if (archived && !window.confirm(t("archiveConfirm", { name: store.name }))) return;
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const res = await archiveManualStoreAction({ storeId: store.id, archived, expectedUpdatedAt: store.updatedAt });
      if (!res.ok) setError(res.error === "duplicate" ? t("nameTaken") : message(res));
      else setNotice(t(archived ? "archivedDone" : "restoredDone", { name: store.name }));
      router.refresh();
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-base font-semibold">{t("title")}</h1>
          <p className="max-w-2xl text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        {canManage ? (
          <Button type="button" className="min-h-11" onClick={() => open("new")}>
            <Plus className="size-4" aria-hidden="true" />
            {t("add")}
          </Button>
        ) : null}
      </div>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {notice ? <Alert variant="success">{notice}</Alert> : null}

      {stores.length === 0 ? (
        <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">{t("empty")}</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {stores.map((store) => (
            <li key={store.id} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  <span className="break-words">{store.name}</span>
                  {store.archived ? <StatusBadge tone="neutral">{t("archived")}</StatusBadge> : null}
                </p>
                <p className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                  <span className="tabular-nums">{t("listedSkus", { count: store.listedCount, n: formatNumber(store.listedCount, locale) })}</span>
                  {store.url ? (
                    <a
                      href={store.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-11 items-center gap-1 break-all underline underline-offset-4 sm:min-h-0"
                    >
                      {store.url}
                      <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
                    </a>
                  ) : null}
                </p>
              </div>
              {canManage ? (
                <div className="flex gap-2">
                  {store.archived ? null : (
                    <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => open(store)} aria-label={t("editNamed", { name: store.name })}>
                      {t("edit")}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={pending}
                    onClick={() => setArchived(store, !store.archived)}
                    aria-label={t(store.archived ? "restoreNamed" : "archiveNamed", { name: store.name })}
                  >
                    {t(store.archived ? "restore" : "archive")}
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <Sheet open={editing !== null} onOpenChange={(next) => !next && !pending && setEditing(null)}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-md">
          <SheetHeader>
            <SheetTitle>{t(editing === "new" ? "add" : "editTitle")}</SheetTitle>
            <SheetDescription>{t("formHint")}</SheetDescription>
          </SheetHeader>
          {formError ? <Alert variant="destructive" className="mt-4">{formError}</Alert> : null}
          {editing ? (
            <form onSubmit={onSubmit} className="mt-4 space-y-4" noValidate>
              <fieldset disabled={pending} className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="store-name">{t("name")}</Label>
                  <Input id="store-name" name="name" required maxLength={80} defaultValue={editing === "new" ? "" : editing.name} className="min-h-11" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="store-url">{t("url")}</Label>
                  <Input
                    id="store-url"
                    name="url"
                    type="url"
                    inputMode="url"
                    maxLength={500}
                    placeholder="https://"
                    defaultValue={editing === "new" ? "" : (editing.url ?? "")}
                    className="min-h-11"
                  />
                </div>
                <Button type="submit" className="min-h-11 w-full">{pending ? tCommon("saving") : tCommon("save")}</Button>
              </fieldset>
            </form>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
