"use client";

import { useTranslations } from "next-intl";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { AddressDto } from "@/lib/orders/dto";

export function AddressFields({
  prefix,
  legend,
  defaults,
  onChange,
}: {
  prefix: string;
  legend: string;
  defaults?: AddressDto | null;
  onChange?: () => void;
}) {
  const t = useTranslations("orders");
  const fields: { name: string; label: string; value: string | null | undefined; max?: number }[] = [
    { name: "line1", label: t("addressLine1"), value: defaults?.line1 },
    { name: "line2", label: t("addressLine2"), value: defaults?.line2 },
    { name: "city", label: t("city"), value: defaults?.city },
    { name: "region", label: t("region"), value: defaults?.region },
    { name: "postalCode", label: t("postalCode"), value: defaults?.postalCode },
    { name: "countryCode", label: t("country"), value: defaults?.countryCode, max: 2 },
  ];
  return (
    <fieldset className="space-y-2 rounded-md border p-3">
      <legend className="px-1 text-sm font-medium">{legend}</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {fields.map((field) => (
          <div key={field.name} className="space-y-1.5">
            <Label htmlFor={`${prefix}-${field.name}`}>{field.label}</Label>
            <Input
              id={`${prefix}-${field.name}`}
              name={`${prefix}.${field.name}`}
              defaultValue={field.value ?? ""}
              maxLength={field.max}
              autoComplete="off"
              className="min-h-11"
              onChange={onChange}
            />
          </div>
        ))}
      </div>
    </fieldset>
  );
}

export function readAddress(fd: FormData, prefix: string) {
  const get = (key: string) => {
    const value = String(fd.get(`${prefix}.${key}`) ?? "").trim();
    return value ? value : null;
  };
  return {
    line1: get("line1"),
    line2: get("line2"),
    city: get("city"),
    region: get("region"),
    postalCode: get("postalCode"),
    countryCode: get("countryCode"),
  };
}
