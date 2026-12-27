"use client";

import { Download, FileSpreadsheet, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";

import { commitCatalogImportAction, previewCatalogImportAction } from "@/app/(dashboard)/catalog/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { CatalogImportResult, CatalogImportRowResult } from "@/lib/catalog/csv-import";
import { CATALOG_IMPORT_MAX_BYTES } from "@/lib/catalog/csv-import";
import { newIdempotencyKey } from "@/lib/catalog/idempotency";
import { formatDate } from "@/lib/format";

type Step = 1 | 2 | 3;

export function CatalogImportDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useTranslations("catalog.importUi");
  const tImport = useTranslations("catalog.import");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const router = useRouter();
  const [step, setStep] = useState<Step>(1);
  const [file, setFile] = useState<File | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [preview, setPreview] = useState<CatalogImportResult | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const fileRef = useRef<HTMLInputElement>(null);

  const reset = useCallback(() => {
    setStep(1);
    setFile(null);
    setIdempotencyKey("");
    setPreview(null);
    setFileError(null);
    setActionError(null);
    setNotice(null);
    if (fileRef.current) fileRef.current.value = "";
  }, []);

  useEffect(() => {
    if (!open) reset();
  }, [open, reset]);

  function mapFileError(code: string, detail?: string | null) {
    if (code === "unknown_column" && detail) {
      return tImport("fileErrors.unknown_column", { column: detail });
    }
    if (code === "duplicate_column" && detail) {
      return tImport("fileErrors.duplicate_column", { column: detail });
    }
    const key = `fileErrors.${code}` as Parameters<typeof tImport>[0];
    try {
      return tImport(key);
    } catch {
      return code;
    }
  }

  function mapRowError(field: string, code: string, sku?: string) {
    const rowKey = `rowErrors.${code}` as Parameters<typeof tImport>[0];
    try {
      // Always pass `sku` (placeholder when absent) so `{sku}` messages never miss an argument.
      return tImport(rowKey, { sku: sku || "—" });
    } catch {
      return `${field}: ${code}`;
    }
  }

  function mapWarning(code: string) {
    const key = `rowWarnings.${code}` as Parameters<typeof tImport>[0];
    try {
      return tImport(key);
    } catch {
      return code;
    }
  }

  function onPickFile(selected: File | undefined) {
    setFileError(null);
    setPreview(null);
    setActionError(null);
    if (!selected) {
      setFile(null);
      setIdempotencyKey("");
      return;
    }
    if (!selected.name.toLowerCase().endsWith(".csv")) {
      setFileError(tImport("fileErrors.unsupported_type"));
      setFile(null);
      return;
    }
    if (selected.size > CATALOG_IMPORT_MAX_BYTES) {
      setFileError(tImport("fileErrors.too_large"));
      setFile(null);
      return;
    }
    setFile(selected);
    setIdempotencyKey(newIdempotencyKey("catimp"));
    setStep(2);
  }

  function runPreview() {
    if (!file) return;
    const fd = new FormData();
    fd.set("file", file);
    setFileError(null);
    setActionError(null);
    startTransition(async () => {
      const res = await previewCatalogImportAction(fd);
      if (!res.ok) {
        const fileCode = res.fieldErrors?.file?.[0];
        if (fileCode) setFileError(mapFileError(fileCode, res.detail));
        else setActionError(message(res));
        return;
      }
      setPreview(res.data);
      setStep(3);
    });
  }

  function runCommit() {
    if (!file || !idempotencyKey || !preview) return;
    const fd = new FormData();
    fd.set("file", file);
    fd.set("idempotencyKey", idempotencyKey);
    setActionError(null);
    setNotice(null);
    startTransition(async () => {
      const res = await commitCatalogImportAction(fd);
      if (!res.ok) {
        const fileCode = res.fieldErrors?.file?.[0];
        if (fileCode) setFileError(mapFileError(fileCode, res.detail));
        else setActionError(message(res));
        return;
      }
      const { status, summary } = res.data;
      if (status === "rejected") {
        setPreview(res.data);
        setActionError(t("commitRejected"));
        return;
      }
      if (status === "replayed") setNotice(t("commitReplayed"));
      else if (status === "committed") {
        setNotice(
          t("commitSuccess", {
            create: summary.create,
            stockIn: summary.stockIn,
            bundleCreate: summary.bundleCreate,
            bundleUpdate: summary.bundleUpdate,
            noop: summary.noop,
          })
        );
      }
      // Keep the drawer open so the result stays visible; the user closes it (Close resets state).
      router.refresh();
      setPreview(null);
      setFile(null);
      setIdempotencyKey("");
      setStep(1);
      if (fileRef.current) fileRef.current.value = "";
    });
  }

  const summary = preview?.summary;
  const canCommit =
    preview &&
    summary &&
    summary.errors === 0 &&
    summary.totalRows > 0 &&
    preview.status === "preview";

  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
        <SheetHeader className="shrink-0 border-b px-6 py-4 pr-14">
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("subtitle")}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
          <ol className="flex gap-2 text-xs text-muted-foreground" aria-label={t("stepsLabel")}>
            {([1, 2, 3] as const).map((n) => (
              <li key={n} className={step === n ? "font-medium text-foreground" : undefined}>
                {n === 1 ? t("step1") : n === 2 ? t("step2") : t("step3")}
              </li>
            ))}
          </ol>

          {fileError ? <Alert variant="destructive">{fileError}</Alert> : null}
          {actionError ? <Alert variant="destructive">{actionError}</Alert> : null}
          {notice ? <Alert variant="success">{notice}</Alert> : null}

          {step >= 1 ? (
            <section className="space-y-3 rounded-md border p-4">
              <h3 className="text-sm font-medium">{t("sampleTitle")}</h3>
              <p className="text-sm text-muted-foreground">{t("rulesBody")}</p>
              <p className="text-sm text-muted-foreground">{t("rulesBundle")}</p>
              <p className="text-sm text-muted-foreground">{t("rulesType")}</p>
              <p className="text-sm text-muted-foreground">{t("rulesCost")}</p>
              <p className="text-sm text-muted-foreground">
                {t.rich("rulesBatches", { col: (chunks) => <code className="rounded bg-muted px-1 font-mono text-xs">{chunks}</code> })}
              </p>
              <Button type="button" variant="outline" className="min-h-11 cursor-pointer" asChild>
                <a href="/catalog/import/sample">
                  <Download className="size-4" aria-hidden="true" />
                  {t("downloadSample")}
                </a>
              </Button>
            </section>
          ) : null}

          {step >= 1 ? (
            <fieldset disabled={pending} className="space-y-3 rounded-md border p-4">
              <h3 className="text-sm font-medium">{t("uploadTitle")}</h3>
              <div className="space-y-1.5">
                <Label htmlFor="cat-import-file">{t("fileLabel")}</Label>
                <Input
                  ref={fileRef}
                  id="cat-import-file"
                  type="file"
                  accept=".csv,text/csv"
                  className="min-h-11"
                  onChange={(e) => onPickFile(e.target.files?.[0])}
                />
                {file ? (
                  <p className="text-xs text-muted-foreground">
                    <FileSpreadsheet className="mr-1 inline size-3.5" aria-hidden="true" />
                    {file.name}{" "}
                    <span className="tabular-nums">({Math.ceil(file.size / 1024)} KB)</span>
                  </p>
                ) : null}
              </div>
              {file && !preview ? (
                <Button type="button" className="min-h-11 cursor-pointer" disabled={pending} onClick={runPreview}>
                  {pending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                  {pending ? t("previewing") : t("runPreview")}
                </Button>
              ) : null}
            </fieldset>
          ) : null}

          {step >= 3 && preview && summary ? (
            <fieldset disabled={pending} className="space-y-3">
              <h3 className="text-sm font-medium">{t("previewTitle")}</h3>
              <ImportSummaryPills summary={summary} t={t} />
              <div className="overflow-x-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="tabular-nums">{t("colRow")}</TableHead>
                      <TableHead>{t("colSku")}</TableHead>
                      <TableHead>{t("colAction")}</TableHead>
                      <TableHead>{t("colWarehouse")}</TableHead>
                      <TableHead className="tabular-nums">{t("colQty")}</TableHead>
                      <TableHead>{t("colBatch")}</TableHead>
                      <TableHead>{t("colNotes")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {preview.rows.slice(0, 50).map((row) => (
                      <ImportPreviewRow key={`${row.row}-${row.sku}`} row={row} mapRowError={mapRowError} mapWarning={mapWarning} t={t} />
                    ))}
                  </TableBody>
                </Table>
              </div>
              {preview.rows.length > 50 ? (
                <p className="text-xs text-muted-foreground tabular-nums">{t("previewTruncated", { count: preview.rows.length })}</p>
              ) : null}
              <Button
                type="button"
                className="min-h-11 w-full cursor-pointer"
                disabled={!canCommit || pending}
                onClick={runCommit}
              >
                {pending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                {pending ? t("committing") : t("confirmImport")}
              </Button>
            </fieldset>
          ) : null}
        </div>
        <div className="shrink-0 border-t px-6 py-3">
          <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={onClose} disabled={pending}>
            {tCommon("close")}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}

function ImportSummaryPills({
  summary,
  t,
}: {
  summary: CatalogImportResult["summary"];
  t: ReturnType<typeof useTranslations<"catalog.importUi">>;
}) {
  const pills: { key: keyof typeof summary; tone?: "warning" | "danger" }[] = [
    { key: "totalRows" },
    { key: "create" },
    { key: "stockIn" },
    { key: "bundleCreate" },
    { key: "bundleUpdate" },
    { key: "noop" },
    { key: "errors", tone: summary.errors > 0 ? "danger" : undefined },
    { key: "unitsIn" },
  ];
  return (
    <ul className="flex flex-wrap gap-2">
      {pills.map(({ key, tone }) => (
        <li key={key}>
          <StatusBadge tone={tone ?? "neutral"}>
            <span>{t(`pill_${key}`)}</span>{" "}
            <span className="tabular-nums font-medium">{String(summary[key])}</span>
          </StatusBadge>
        </li>
      ))}
    </ul>
  );
}

function ImportPreviewRow({
  row,
  mapRowError,
  mapWarning,
  t,
}: {
  row: CatalogImportRowResult;
  mapRowError: (field: string, code: string, sku?: string) => string;
  mapWarning: (code: string) => string;
  t: ReturnType<typeof useTranslations<"catalog.importUi">>;
}) {
  const locale = useLocale();
  const actionTone =
    row.action === "error"
      ? "danger"
      : row.action === "create"
        ? "success"
        : row.action === "stock_in"
          ? "info"
          : row.action === "bundle_update"
            ? "info"
            : "neutral";
  const recipe =
    row.isBundle && row.bundleItems && row.bundleItems.length > 0
      ? row.bundleItems.map((item) => t("bundleRecipeLine", { sku: item.sku, qty: item.quantity })).join(", ")
      : null;
  return (
    <TableRow>
      <TableCell className="tabular-nums">{row.row}</TableCell>
      <TableCell className="font-mono text-xs tabular-nums">
        <div>{row.sku || "—"}</div>
        {recipe ? <p className="mt-0.5 font-sans text-[11px] text-muted-foreground">{recipe}</p> : null}
      </TableCell>
      <TableCell>
        <StatusBadge tone={actionTone}>{t(`action_${row.action}`)}</StatusBadge>
      </TableCell>
      <TableCell className="font-mono text-xs tabular-nums">{row.warehouseCode ?? "—"}</TableCell>
      <TableCell className="tabular-nums">{row.stockQty ?? "—"}</TableCell>
      <TableCell className="whitespace-nowrap text-xs tabular-nums">
        {row.batchNumber ? <span className="block font-mono">{row.batchNumber}</span> : null}
        {row.expiryDate ? <span className="block text-muted-foreground">{t("batchExpiry", { date: formatDate(row.expiryDate, locale, "UTC") })}</span> : null}
        {!row.batchNumber && !row.expiryDate ? "—" : null}
      </TableCell>
      <TableCell className="max-w-[12rem] text-xs">
        {row.warnings.map((w) => (
          <p key={w} className="text-muted-foreground">
            {mapWarning(w)}
          </p>
        ))}
        {row.errors.map((e, i) => (
          <p key={`${e.field}-${e.code}-${i}`} className="text-destructive">
            {mapRowError(e.field, e.code, e.sku)}
          </p>
        ))}
      </TableCell>
    </TableRow>
  );
}