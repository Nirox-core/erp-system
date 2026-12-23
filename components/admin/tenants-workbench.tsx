"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback } from "react";

import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate } from "@/lib/format";
import type { PlanOption, PlatformTenantDetail, PlatformTenantRow } from "@/lib/platform/dto";
import { TENANT_STATES } from "@/lib/platform/schemas";

import { TenantDrawer } from "./tenant-drawer";

export function TenantsWorkbench({
  rows,
  totalRows,
  filters,
  tenant,
  plans,
}: {
  rows: PlatformTenantRow[];
  totalRows: number;
  filters: { q?: string; state?: string; plan?: string; page: number; pageSize: number };
  tenant: PlatformTenantDetail | null;
  plans: PlanOption[];
}) {
  const t = useTranslations("admin");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();

  const push = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        if (!value) next.delete(key);
        else next.set(key, value);
      }
      router.push(`/admin/tenants?${next.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  const pageCount = Math.max(1, Math.ceil(totalRows / filters.pageSize));
  const tenantId = searchParams.get("tenantId");

  return (
    <div className="space-y-4">
      <SectionHead title={t("tenantsTitle")} subtitle={t("tenantsSubtitle")} />
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          push({ q: String(fd.get("q") ?? "") || undefined, state: String(fd.get("state") ?? "") || undefined, plan: String(fd.get("plan") ?? "") || undefined, page: "1" });
        }}
      >
        <FilterSearch name="q" label={t("search")} defaultValue={filters.q} />
        <div className="space-y-1">
          <Label htmlFor="adm-state">{t("state")}</Label>
          <NativeSelect id="adm-state" name="state" key={filters.state ?? ""} defaultValue={filters.state ?? ""} className="min-h-11">
            <option value="">{t("filterAny")}</option>
            {TENANT_STATES.map((s) => (
              <option key={s} value={s}>
                {t(`tenantState.${s}` as "tenantState.active")}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="adm-plan">{t("plan")}</Label>
          <NativeSelect id="adm-plan" name="plan" key={filters.plan ?? ""} defaultValue={filters.plan ?? ""} className="min-h-11">
            <option value="">{t("filterAny")}</option>
            {plans.map((p) => (
              <option key={p.code} value={p.code}>
                {p.name}
              </option>
            ))}
          </NativeSelect>
        </div>
        <Button type="submit" variant="outline" className="min-h-11">
          {t("applyFilters")}
        </Button>
      </form>
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("tenant")}</TableHead>
              <TableHead>{t("plan")}</TableHead>
              <TableHead>{t("state")}</TableHead>
              <TableHead>{t("workspaceMode")}</TableHead>
              <TableHead>{t("members")}</TableHead>
              <TableHead>{t("created")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell>
                  <button type="button" className="min-h-11 cursor-pointer text-left hover:underline" onClick={() => push({ tenantId: row.id })}>
                    <span className="font-medium">{row.name}</span>
                    <span className="block font-mono text-xs text-muted-foreground">{row.slug}</span>
                  </button>
                </TableCell>
                <TableCell>{row.planName ?? "—"}</TableCell>
                <TableCell>
                  <StatusBadge tone={row.state === "suspended" ? "danger" : "info"}>{t(`tenantState.${row.state}` as "tenantState.active")}</StatusBadge>
                </TableCell>
                <TableCell>
                  <StatusBadge tone={row.sandboxMode ? "warning" : "success"}>{t(row.sandboxMode ? "modeSandbox" : "modeLive")}</StatusBadge>
                </TableCell>
                <TableCell className="tabular-nums">{row.members}</TableCell>
                <TableCell className="tabular-nums text-muted-foreground">{formatDate(row.createdAt, locale)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <TablePager page={filters.page} pageCount={pageCount} onPrev={() => push({ page: String(filters.page - 1) })} onNext={() => push({ page: String(filters.page + 1) })} t={t} />
      {tenantId && tenant ? <TenantDrawer key={tenant.tenant.tenantId} tenant={tenant} plans={plans} onClose={() => push({ tenantId: undefined })} /> : null}
    </div>
  );
}

function SectionHead({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div>
      <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
      <p className="text-sm text-muted-foreground">{subtitle}</p>
    </div>
  );
}

function FilterSearch({ name, label, defaultValue }: { name: string; label: string; defaultValue?: string }) {
  return (
    <div className="min-w-[12rem] flex-1 space-y-1">
      <Label htmlFor={`adm-${name}`}>{label}</Label>
      <Input id={`adm-${name}`} name={name} key={defaultValue ?? ""} defaultValue={defaultValue ?? ""} className="min-h-11" />
    </div>
  );
}

function TablePager({ page, pageCount, onPrev, onNext, t }: { page: number; pageCount: number; onPrev: () => void; onNext: () => void; t: ReturnType<typeof useTranslations<"admin">> }) {
  return (
    <div className="flex justify-end gap-2">
      <Button type="button" variant="outline" className="min-h-11" disabled={page <= 1} onClick={onPrev}>
        {t("prevPage")}
      </Button>
      <span className="inline-flex min-h-11 items-center tabular-nums">{t("pageOf", { page, total: pageCount })}</span>
      <Button type="button" variant="outline" className="min-h-11" disabled={page >= pageCount} onClick={onNext}>
        {t("nextPage")}
      </Button>
    </div>
  );
}