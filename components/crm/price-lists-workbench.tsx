"use client";

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type VisibilityState,
} from "@tanstack/react-table";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState, useTransition } from "react";

import type { ProductSearchHit } from "@/app/(dashboard)/catalog/actions";
import { assignB2bAccountAction } from "@/app/(dashboard)/crm/actions";
import { savePriceListAction } from "@/app/(dashboard)/price-lists/actions";
import { useQueryPatch } from "@/components/crm/use-query-patch";
import { SkuCombobox } from "@/components/commerce/sku-combobox";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { PriceListDetail, PriceListDto } from "@/lib/crm/dto";
import type { ActionFailure } from "@/lib/db/errors";
import { formatDateTime, formatMoney, formatNumber } from "@/lib/format";

type Tier = { key: string; productId: string; sku: string; name: string; minQty: string; unitPrice: string };
type AccountRef = { id: string; name: string; priceListId: string | null; assignedUserId: string | null; updatedAt: string };

function tiersFrom(detail: PriceListDetail | null): Tier[] {
  return (detail?.items ?? []).map((item) => ({
    key: item.id,
    productId: item.productId,
    sku: item.sku,
    name: item.name,
    minQty: item.minQty,
    unitPrice: item.unitPrice,
  }));
}

export function PriceListsWorkbench({
  lists,
  detail,
  openNew,
  featureEnabled,
  canManage,
  canAssign,
  accounts,
  baseCurrency,
  timeZone,
  historySlot,
}: {
  lists: PriceListDto[];
  detail: PriceListDetail | null;
  openNew: boolean;
  featureEnabled: boolean;
  canManage: boolean;
  canAssign: boolean;
  accounts: AccountRef[];
  baseCurrency: string | null;
  timeZone: string;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("crm");
  const tQuote = useTranslations("quotations");
  const locale = useLocale();
  const push = useQueryPatch("/crm/price-lists");
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({});
  const readOnly = !canManage || !featureEnabled;

  const columns = useMemo<ColumnDef<PriceListDto>[]>(
    () => [
      {
        id: "name",
        header: t("priceName"),
        enableHiding: false,
        cell: ({ row }) => (
          <button type="button" className="min-h-11 cursor-pointer text-left hover:underline" onClick={() => push({ list: row.original.id, new: undefined })}>
            {row.original.name}
          </button>
        ),
      },
      { id: "currency", header: t("priceCurrency"), cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.currency}</span> },
      { id: "items", header: t("priceItems"), cell: ({ row }) => <span className="tabular-nums">{formatNumber(row.original.itemCount, locale)}</span> },
      {
        id: "flags",
        header: t("status"),
        cell: ({ row }) => (
          <span className="inline-flex gap-1">
            {row.original.isDefault ? <StatusBadge tone="info">{t("priceDefault")}</StatusBadge> : null}
            <StatusBadge tone={row.original.isActive ? "success" : "neutral"}>{row.original.isActive ? t("priceActive") : t("priceInactive")}</StatusBadge>
          </span>
        ),
      },
      {
        id: "updated",
        header: t("priceUpdated"),
        cell: ({ row }) => (
          <time className="tabular-nums" dateTime={row.original.updatedAt}>
            {formatDateTime(row.original.updatedAt, locale, timeZone)}
          </time>
        ),
      },
    ],
    [locale, push, t, timeZone]
  );

  const table = useReactTable({
    data: lists,
    columns,
    state: { columnVisibility },
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.id,
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("priceTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("priceSubtitle")}</p>
        </div>
        {canManage && featureEnabled ? (
          <Button type="button" className="min-h-11 cursor-pointer" onClick={() => push({ new: "1", list: undefined })}>
            {t("createList")}
          </Button>
        ) : null}
      </div>
      {!featureEnabled ? <Alert>{t("featureOff")}</Alert> : null}
      {readOnly && featureEnabled ? <Alert>{t("readOnly")}</Alert> : null}
      <div className="flex justify-end">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" className="min-h-11 cursor-pointer">
              {t("columns")}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            {table
              .getAllColumns()
              .filter((column) => column.getCanHide())
              .map((column) => (
                <DropdownMenuItem key={column.id} onSelect={(event) => { event.preventDefault(); column.toggleVisibility(); }}>
                  {String(column.columnDef.header)}
                </DropdownMenuItem>
              ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((group) => (
              <TableRow key={group.id}>
                {group.headers.map((header) => (
                  <TableHead key={header.id}>{flexRender(header.column.columnDef.header, header.getContext())}</TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {lists.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columns.length} className="h-24 text-center text-muted-foreground">
                  {t("noLists")}
                </TableCell>
              </TableRow>
            ) : (
              table.getRowModel().rows.map((row) => (
                <TableRow key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
                  ))}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {openNew || detail ? (
        <PriceListDrawer
          key={detail?.id ?? "new"}
          detail={detail}
          readOnly={readOnly}
          canAssign={canAssign && featureEnabled}
          accounts={accounts}
          baseCurrency={baseCurrency}
          stockLabel={tQuote("available")}
          historySlot={historySlot}
          onClose={() => push({ list: undefined, new: undefined })}
        />
      ) : null}
    </div>
  );
}

function PriceListDrawer({
  detail,
  readOnly,
  canAssign,
  accounts,
  baseCurrency,
  stockLabel,
  historySlot,
  onClose,
}: {
  detail: PriceListDetail | null;
  readOnly: boolean;
  canAssign: boolean;
  accounts: AccountRef[];
  baseCurrency: string | null;
  stockLabel: string;
  historySlot: React.ReactNode;
  onClose: () => void;
}) {
  const t = useTranslations("crm");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [tiers, setTiers] = useState<Tier[]>(() => tiersFrom(detail));
  const [active, setActive] = useState(detail?.isActive ?? true);
  const [accountId, setAccountId] = useState("");
  const assigned = detail ? accounts.filter((account) => account.priceListId === detail.id) : [];

  function fail(result: ActionFailure) {
    const extra = Object.values(result.fieldErrors ?? {})
      .flat()
      .filter((code): code is string => Boolean(code))
      .map((code) => (code === "duplicate_tier" ? t("validationDuplicate") : code === "required" ? t("validationRequired") : code))
      .join(" ");
    setError(extra || message(result));
    reportError(result);
  }

  function addTier(hit: ProductSearchHit) {
    setTiers((current) => [
      ...current,
      { key: crypto.randomUUID(), productId: hit.id, sku: hit.sku, name: hit.name, minQty: "1", unitPrice: "" },
    ]);
  }

  return (
    <Sheet open onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <SheetHeader className="shrink-0 border-b px-6 py-4 pr-14">
          <SheetTitle>{detail?.name ?? t("createList")}</SheetTitle>
          <SheetDescription>{detail ? t("currencyLocked") : t("priceSubtitle")}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
        <form
          className="space-y-4 px-6 py-4"
          onSubmit={(event) => {
            event.preventDefault();
            const fd = new FormData(event.currentTarget);
            startTransition(async () => {
              const result = await savePriceListAction({
                id: detail?.id,
                expectedUpdatedAt: detail?.updatedAt,
                name: String(fd.get("name") ?? ""),
                description: String(fd.get("description") ?? ""),
                currency: String(fd.get("currency") ?? baseCurrency ?? ""),
                isDefault: fd.get("isDefault") === "on",
                isActive: active,
                items: tiers.map((tier) => ({ productId: tier.productId, minQty: tier.minQty || "1", unitPrice: tier.unitPrice })),
              });
              if (!result.ok) {
                fail(result);
                return;
              }
              setError(null);
              router.push(`/crm/price-lists?list=${result.data.id}`, { scroll: false });
              router.refresh();
            });
          }}
        >
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          <fieldset className="space-y-3" disabled={pending || readOnly}>
            <div className="space-y-1.5">
              <Label htmlFor="pl-name">{t("priceName")}</Label>
              <Input id="pl-name" name="name" required minLength={2} maxLength={120} defaultValue={detail?.name ?? ""} className="min-h-11" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pl-description">{t("priceDescription")}</Label>
              <Textarea id="pl-description" name="description" maxLength={500} defaultValue={detail?.description ?? ""} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pl-currency">{t("priceCurrency")}</Label>
              <Input
                id="pl-currency"
                name="currency"
                required
                maxLength={3}
                readOnly={Boolean(detail)}
                defaultValue={detail?.currency ?? baseCurrency ?? ""}
                className="min-h-11 font-mono uppercase tabular-nums"
              />
            </div>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" name="isActive" className="size-4" checked={active} onChange={(event) => setActive(event.target.checked)} />
              {t("priceActive")}
            </label>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" name="isDefault" className="size-4" defaultChecked={detail?.isDefault ?? false} disabled={!active} />
              {t("priceDefault")}
            </label>
            {!readOnly ? <SkuCombobox label={t("addTier")} stockLabel={stockLabel} onPick={addTier} /> : null}
            <ul className="space-y-2">
              {tiers.map((tier) => (
                <li key={tier.key} className="grid gap-2 rounded-md border p-3 sm:grid-cols-[1fr_8rem_8rem_auto] sm:items-end">
                  <p className="text-sm">
                    <span className="font-mono tabular-nums">{tier.sku}</span>
                    <span className="text-muted-foreground"> · {tier.name}</span>
                  </p>
                  <div className="space-y-1.5">
                    <Label htmlFor={`qty-${tier.key}`}>{t("minQty")}</Label>
                    <Input
                      id={`qty-${tier.key}`}
                      inputMode="decimal"
                      value={tier.minQty}
                      className="min-h-11 tabular-nums"
                      onChange={(event) => setTiers((current) => current.map((item) => (item.key === tier.key ? { ...item, minQty: event.target.value } : item)))}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`price-${tier.key}`}>{t("unitPrice")}</Label>
                    <Input
                      id={`price-${tier.key}`}
                      inputMode="decimal"
                      value={tier.unitPrice}
                      className="min-h-11 tabular-nums"
                      onChange={(event) => setTiers((current) => current.map((item) => (item.key === tier.key ? { ...item, unitPrice: event.target.value } : item)))}
                    />
                  </div>
                  {!readOnly ? (
                    <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => setTiers((current) => current.filter((item) => item.key !== tier.key))}>
                      {tCommon("remove")}
                    </Button>
                  ) : (
                    <span className="tabular-nums">{formatMoney(tier.unitPrice, detail?.currency, locale)}</span>
                  )}
                </li>
              ))}
            </ul>
            {!readOnly ? (
              <Button type="submit" className="min-h-11 cursor-pointer">
                {pending ? tCommon("saving") : t("saveList")}
              </Button>
            ) : null}
          </fieldset>
        </form>
        {detail ? (
          <section className="space-y-3 border-t px-6 py-4" aria-label={t("assignedAccounts")}>
            <h3 className="text-sm font-medium">{t("assignedAccounts")}</h3>
            {assigned.length === 0 ? <p className="text-sm text-muted-foreground">{t("noRows")}</p> : null}
            <ul className="space-y-2">
              {assigned.map((account) => (
                <li key={account.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span>{account.name}</span>
                  {canAssign ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 cursor-pointer"
                      disabled={pending}
                      onClick={() =>
                        startTransition(async () => {
                          const result = await assignB2bAccountAction({
                            accountId: account.id,
                            expectedUpdatedAt: account.updatedAt,
                            priceListId: null,
                            assignedUserId: account.assignedUserId,
                          });
                          if (!result.ok) {
                            fail(result);
                            return;
                          }
                          router.refresh();
                        })
                      }
                    >
                      {t("unassign")}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            {canAssign ? (
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <Label htmlFor="pl-account">{t("pickAccount")}</Label>
                  <NativeSelect id="pl-account" className="min-h-11" value={accountId} onChange={(event) => setAccountId(event.target.value)}>
                    <option value="">{t("unassigned")}</option>
                    {accounts
                      .filter((account) => account.priceListId !== detail.id)
                      .map((account) => (
                        <option key={account.id} value={account.id}>
                          {account.name}
                        </option>
                      ))}
                  </NativeSelect>
                </div>
                <Button
                  type="button"
                  className="min-h-11 cursor-pointer"
                  disabled={pending || !accountId}
                  onClick={() => {
                    const account = accounts.find((item) => item.id === accountId);
                    if (!account) return;
                    startTransition(async () => {
                      const result = await assignB2bAccountAction({
                        accountId: account.id,
                        expectedUpdatedAt: account.updatedAt,
                        priceListId: detail.id,
                        assignedUserId: account.assignedUserId,
                      });
                      if (!result.ok) {
                        fail(result);
                        return;
                      }
                      setAccountId("");
                      router.refresh();
                    });
                  }}
                >
                  {t("assignThis")}
                </Button>
              </div>
            ) : null}
          </section>
        ) : null}
        <div className="px-6 pb-6">{historySlot}</div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
