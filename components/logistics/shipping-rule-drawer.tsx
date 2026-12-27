"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { shippingRuleSaveSchema } from "@/lib/logistics/schemas";
import { deleteShippingRuleAction, saveShippingRuleAction } from "@/app/(dashboard)/logistics/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { CourierConnectionDto, ShippingRuleDto } from "@/lib/logistics/dto";
import type { RuleConditions } from "@/lib/logistics/rules";
import { ORDER_CHANNELS } from "@/lib/orders/schemas";

export function ShippingRuleDrawer({
  open,
  rule,
  connections,
  canMutate,
  onClose,
}: {
  open: boolean;
  rule: ShippingRuleDto | null;
  connections: CourierConnectionDto[];
  canMutate: boolean;
  onClose: () => void;
}) {
  const t = useTranslations("logistics");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "shipping-rule" });
  const sheetKey = rule?.id ?? (open ? "new" : "closed");

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canMutate) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    const conditions: RuleConditions = {};
    const channel = String(fd.get("channel") ?? "");
    if (channel) conditions.channels = [channel];
    const pay = String(fd.get("paymentType") ?? "");
    if (pay === "prepaid" || pay === "cod" || pay === "credit") conditions.paymentTypes = [pay];
    const b2b = String(fd.get("isB2b") ?? "");
    if (b2b === "true") conditions.isB2b = true;
    if (b2b === "false") conditions.isB2b = false;
    const minW = String(fd.get("minWeightKg") ?? "").trim();
    const maxW = String(fd.get("maxWeightKg") ?? "").trim();
    if (minW) conditions.minWeightKg = minW;
    if (maxW) conditions.maxWeightKg = maxW;
    const minV = String(fd.get("minOrderValue") ?? "").trim();
    const maxV = String(fd.get("maxOrderValue") ?? "").trim();
    if (minV) conditions.minOrderValue = minV;
    if (maxV) conditions.maxOrderValue = maxV;
    const country = String(fd.get("country") ?? "").trim().toUpperCase();
    if (country) conditions.countries = [country];
    const input = {
      ruleId: rule?.id ?? null,
      expectedUpdatedAt: rule?.updatedAt,
      name: String(fd.get("name") ?? ""),
      priority: String(fd.get("priority") ?? ""),
      isActive: fd.get("isActive") === "on",
      courierConnectionId: String(fd.get("courierConnectionId") ?? ""),
      serviceCode: String(fd.get("serviceCode") ?? "").trim() || null,
      conditions,
    };
    if (!fields.validate(shippingRuleSaveSchema, input)) return;
    startTransition(async () => {
      const res = await saveShippingRuleAction(input);
      if (!res.ok) {
        setError(fields.report(res));
        return;
      }
      fields.saved();
      router.refresh();
      onClose();
    });
  }

  function onDelete() {
    if (!canMutate || !rule || !window.confirm(tCommon("remove"))) return;
    setError(null);
    startTransition(async () => {
      const res = await deleteShippingRuleAction({ ruleId: rule.id, expectedUpdatedAt: rule.updatedAt });
      if (!res.ok) setError(message(res));
      else {
        router.refresh();
        onClose();
      }
    });
  }

  const defaults = rule?.conditions ?? {};

  return (
    <Sheet open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <SheetContent key={sheetKey} className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader className="pr-14">
          <SheetTitle>{rule ? rule.name : t("addRule")}</SheetTitle>
          <SheetDescription>{t("rulesSubtitle")}</SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-3">{error}</Alert> : null}
        <ErrorForm form={fields} onSubmit={onSubmit} className="mt-4 space-y-3">
          <fieldset disabled={pending || !canMutate} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="rule-name">{t("ruleName")}</Label>
              <Input id="rule-name" name="name" className="min-h-11" defaultValue={rule?.name ?? ""} required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rule-pri">{t("rulePriority")}</Label>
              <Input id="rule-pri" name="priority" type="number" className="min-h-11 tabular-nums" defaultValue={rule?.priority ?? 100} />
            </div>
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" name="isActive" defaultChecked={rule?.isActive ?? true} className="size-4" />
              {t("ruleActive")}
            </label>
            <div className="space-y-1.5">
              <Label htmlFor="rule-cc">{t("ruleCourier")}</Label>
              <NativeSelect id="rule-cc" name="courierConnectionId" className="min-h-11" defaultValue={rule?.courierConnectionId ?? ""} required>
                <option value="" disabled>
                  —
                </option>
                {connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.providerName} · {t(c.profile === "b2b_surface" ? "profileB2b" : "profileB2c")} {c.sandbox ? `(${t("modeSandbox")})` : ""}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rule-svc">{t("ruleService")}</Label>
              <Input id="rule-svc" name="serviceCode" className="min-h-11 font-mono" defaultValue={rule?.serviceCode ?? ""} />
            </div>
            <div className="rounded-md border p-3 space-y-2">
              <p className="text-sm font-medium">{t("ruleConditions")}</p>
              <RuleFieldSelect id="rule-ch" name="channel" label={t("ruleChannel")} defaultValue={defaults.channels?.[0] ?? ""}>
                <option value="">{t("ruleAny")}</option>
                {ORDER_CHANNELS.map((ch) => (
                  <option key={ch} value={ch}>{ch}</option>
                ))}
              </RuleFieldSelect>
              <RuleFieldSelect id="rule-pay" name="paymentType" label={t("colPayment")} defaultValue={defaults.paymentTypes?.[0] ?? ""}>
                <option value="">{t("ruleAny")}</option>
                <option value="prepaid">{t("paymentPrepaid")}</option>
                <option value="cod">{t("paymentCod")}</option>
                <option value="credit">{t("paymentCredit")}</option>
              </RuleFieldSelect>
              <RuleFieldSelect
                id="rule-b2b"
                name="isB2b"
                label={t("ruleBuyerType")}
                defaultValue={defaults.isB2b === undefined ? "" : defaults.isB2b ? "true" : "false"}
              >
                <option value="">{t("ruleAny")}</option>
                <option value="true">{t("ruleB2bOnly")}</option>
                <option value="false">{t("ruleB2cOnly")}</option>
              </RuleFieldSelect>
              <RuleFieldPair a={{ id: "rule-minw", name: "minWeightKg", label: t("ruleMinWeight"), defaultValue: defaults.minWeightKg }} b={{ id: "rule-maxw", name: "maxWeightKg", label: t("ruleMaxWeight"), defaultValue: defaults.maxWeightKg }} />
              <RuleFieldPair a={{ id: "rule-minv", name: "minOrderValue", label: t("ruleMinValue"), defaultValue: defaults.minOrderValue }} b={{ id: "rule-maxv", name: "maxOrderValue", label: t("ruleMaxValue"), defaultValue: defaults.maxOrderValue }} />
              <div className="space-y-1.5">
                <Label htmlFor="rule-country">{t("ruleCountry")}</Label>
                <Input id="rule-country" data-field="conditions.countries.0" name="country" className="min-h-11 uppercase" defaultValue={defaults.countries?.[0] ?? ""} maxLength={2} />
              </div>
            </div>
            {canMutate ? (
              <>
                <Button type="submit" className="min-h-11 w-full">{pending ? tCommon("saving") : tCommon("save")}</Button>
                {rule ? (
                  <Button type="button" variant="destructive" className="min-h-11 w-full" onClick={onDelete}>
                    {tCommon("remove")}
                  </Button>
                ) : null}
              </>
            ) : null}
          </fieldset>
        </ErrorForm>
      </SheetContent>
    </Sheet>
  );
}

function RuleFieldSelect({
  id,
  name,
  label,
  defaultValue,
  children,
}: {
  id: string;
  name: string;
  label: string;
  defaultValue: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <NativeSelect id={id} name={name} className="min-h-11" defaultValue={defaultValue}>
        {children}
      </NativeSelect>
    </div>
  );
}

function RuleFieldPair({
  a,
  b,
}: {
  a: { id: string; name: string; label: string; defaultValue?: string };
  b: { id: string; name: string; label: string; defaultValue?: string };
}) {
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      <RuleFieldInput {...a} />
      <RuleFieldInput {...b} />
    </div>
  );
}

function RuleFieldInput({ id, name, label, defaultValue }: { id: string; name: string; label: string; defaultValue?: string }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} name={name} data-field={`conditions.${name}`} className="min-h-11 tabular-nums" defaultValue={defaultValue ?? ""} />
    </div>
  );
}