"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { supplierSaveSchema } from "@/lib/procurement/schemas";
import { deleteSupplierAction, saveSupplierAction } from "@/app/(dashboard)/procurement/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { ActionFailure } from "@/lib/db/errors";
import type { SupplierDetail } from "@/lib/procurement/dto";

export function SupplierDrawer({
  mode,
  supplier,
  canManage,
  historySlot,
  onClose,
}: {
  mode: "create" | "edit";
  supplier: SupplierDetail | null;
  canManage: boolean;
  historySlot: React.ReactNode;
  onClose: () => void;
}) {
  const t = useTranslations("procurement");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "supplier" });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const open = mode === "create" || Boolean(supplier);

  function fail(result: ActionFailure) {
    setError(message(result));
    reportError(result);
  }

  function onSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage) return;
    const fd = new FormData(event.currentTarget);
    setError(null);
    const contact = {
      name: String(fd.get("contactName") ?? "") || null,
      email: String(fd.get("contactEmail") ?? "") || null,
      phone: String(fd.get("contactPhone") ?? "") || null,
      address: String(fd.get("contactAddress") ?? "") || null,
    };
    /** An emptied number is an error, never 0 or the default. */
    const days = (name: string) => (String(fd.get(name) ?? "").trim() ? Number(fd.get(name)) : Number.NaN);
    const body = {
      supplierId: supplier?.id,
      expectedUpdatedAt: supplier?.updatedAt,
      name: String(fd.get("name") ?? ""),
      currency: String(fd.get("currency") ?? "").toUpperCase(),
      taxId: String(fd.get("taxId") ?? "") || null,
      paymentTermsDays: days("paymentTermsDays"),
      leadTimeDays: days("leadTimeDays"),
      notes: String(fd.get("notes") ?? "") || null,
      contact,
    };
    if (!fields.validate(supplierSaveSchema, body)) return;
    startTransition(async () => {
      const result = await saveSupplierAction(body);
      if (!result.ok) {
        setError(fields.report(result));
        return;
      }
      fields.saved();
      router.refresh();
      if (mode === "create") {
        router.push(`/procurement/suppliers?supplierId=${result.data.supplierId}`, { scroll: false });
      }
    });
  }

  function onDelete() {
    if (!canManage || !supplier) return;
    setError(null);
    startTransition(async () => {
      const result = await deleteSupplierAction({ supplierId: supplier.id, expectedUpdatedAt: supplier.updatedAt });
      if (!result.ok) {
        fail(result);
        return;
      }
      setConfirmDelete(false);
      onClose();
      router.refresh();
    });
  }

  return (
    <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto sm:max-w-lg">
        <SheetHeader className="space-y-1 pr-14 text-left">
          <SheetTitle>{mode === "create" ? t("addSupplier") : supplier?.name ?? t("supplierName")}</SheetTitle>
          <SheetDescription>{mode === "create" ? t("supplierCreateHint") : t("supplierEditHint")}</SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-4 p-4 pt-2">
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          {!canManage ? <Alert>{t("readOnlySupplier")}</Alert> : null}
          <ErrorForm form={fields} className="space-y-4" onSubmit={onSave}>
            <div className="space-y-1">
              <Label htmlFor="sup-name">{t("supplierName")}</Label>
              <Input id="sup-name" name="name" required maxLength={160} defaultValue={supplier?.name ?? ""} disabled={!canManage} className="min-h-11" />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="sup-currency">{t("currency")}</Label>
                <Input id="sup-currency" name="currency" required pattern="[A-Za-z]{3}" maxLength={3} defaultValue={supplier?.currency ?? ""} disabled={!canManage} className="min-h-11 font-mono uppercase" />
              </div>
              <div className="space-y-1">
                <Label htmlFor="sup-tax">{t("taxId")}</Label>
                <Input id="sup-tax" name="taxId" defaultValue={supplier?.taxId ?? ""} disabled={!canManage} className="min-h-11 font-mono" />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="sup-terms">{t("paymentTerms")}</Label>
                <Input id="sup-terms" name="paymentTermsDays" type="number" min={0} max={365} defaultValue={supplier?.paymentTermsDays ?? 30} disabled={!canManage} className="min-h-11 tabular-nums" />
              </div>
              <div className="space-y-1">
                <Label htmlFor="sup-lead">{t("leadTime")}</Label>
                <Input id="sup-lead" name="leadTimeDays" type="number" min={0} max={365} defaultValue={supplier?.leadTimeDays ?? 7} disabled={!canManage} className="min-h-11 tabular-nums" />
              </div>
            </div>
            <fieldset className="space-y-3 rounded-md border p-3">
              <legend className="px-1 text-sm font-medium">{t("contact")}</legend>
              <FieldInput label={t("contactName")} id="contactName" name="contactName" field="contact.name" defaultValue={supplier?.contact.name ?? ""} disabled={!canManage} />
              <FieldInput label={t("contactEmail")} id="contactEmail" name="contactEmail" field="contact.email" type="email" defaultValue={supplier?.contact.email ?? ""} disabled={!canManage} />
              <FieldInput label={t("contactPhone")} id="contactPhone" name="contactPhone" field="contact.phone" defaultValue={supplier?.contact.phone ?? ""} disabled={!canManage} />
              <div className="space-y-1">
                <Label htmlFor="contactAddress">{t("contactAddress")}</Label>
                <Textarea id="contactAddress" name="contactAddress" data-field="contact.address" rows={2} defaultValue={supplier?.contact.address ?? ""} disabled={!canManage} />
              </div>
            </fieldset>
            <div className="space-y-1">
              <Label htmlFor="sup-notes">{t("notes")}</Label>
              <Textarea id="sup-notes" name="notes" rows={3} defaultValue={supplier?.notes ?? ""} disabled={!canManage} />
            </div>
            {canManage ? (
              <Button type="submit" className="min-h-11 w-full" disabled={pending}>
                {pending ? tCommon("saving") : tCommon("save")}
              </Button>
            ) : null}
          </ErrorForm>
          {supplier && supplier.products.length > 0 ? (
            <SideSection title={t("linkedSkus")} hint={t("linkedSkusHint")}>
              <ul className="space-y-1 text-sm">
                {supplier.products.map((p) => (
                  <li key={p.productId} className="flex justify-between gap-2">
                    <span className="font-mono tabular-nums">{p.sku}</span>
                    <span className="truncate text-muted-foreground">{p.name}</span>
                  </li>
                ))}
              </ul>
            </SideSection>
          ) : null}
          {historySlot}
          {canManage && supplier ? (
            <div className="border-t pt-4">
              {!confirmDelete ? (
                <Button type="button" variant="destructive" className="min-h-11 w-full" onClick={() => setConfirmDelete(true)}>
                  {t("deleteSupplier")}
                </Button>
              ) : (
                <div className="space-y-2">
                  <p className="text-sm text-muted-foreground">{t("deleteSupplierConfirm")}</p>
                  <div className="flex gap-2">
                    <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={() => setConfirmDelete(false)}>
                      {tCommon("cancel")}
                    </Button>
                    <Button type="button" variant="destructive" className="min-h-11 flex-1" disabled={pending} onClick={onDelete}>
                      {t("deleteSupplier")}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function FieldInput(props: { label: string; id: string; name: string; /** Path in the validated form. */ field: string; defaultValue?: string; disabled?: boolean; type?: string }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={props.id}>{props.label}</Label>
      <Input id={props.id} name={props.name} data-field={props.field} type={props.type ?? "text"} defaultValue={props.defaultValue} disabled={props.disabled} className="min-h-11" />
    </div>
  );
}

function SideSection({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-1">
      <h3 className="text-sm font-medium">{title}</h3>
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      {children}
    </section>
  );
}