"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { handoverManifestAction } from "@/app/(dashboard)/logistics/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime } from "@/lib/format";
import type { ManifestDto } from "@/lib/logistics/dto";

export function ManifestsWorkbench({
  rows,
  canDispatch,
  timeZone,
}: {
  rows: ManifestDto[];
  canDispatch: boolean;
  timeZone: string;
}) {
  const t = useTranslations("logistics");
  const locale = useLocale();
  const message = useActionMessage();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="space-y-4">
      <h1 className="text-base font-semibold">{t("manifestsTitle")}</h1>
      <p className="text-sm text-muted-foreground">{t("manifestsSubtitle")}</p>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("manifestNumber")}</TableHead>
              <TableHead>{t("colCarrier")}</TableHead>
              <TableHead className="tabular-nums">{t("viewShipments")}</TableHead>
              <TableHead>{t("colStatus")}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-muted-foreground">
                  —
                </TableCell>
              </TableRow>
            ) : (
              rows.map((m) => (
                <TableRow key={m.id}>
                  <TableCell className="font-mono tabular-nums">{m.manifestNumber}</TableCell>
                  <TableCell>{m.carrier ?? m.provider}</TableCell>
                  <TableCell className="tabular-nums">{m.shipmentCount}</TableCell>
                  <TableCell>
                    <StatusBadge tone={m.status === "handed_over" ? "success" : "neutral"}>
                      {m.status === "handed_over" ? t("handedOver") : t("manifestDraft")}
                    </StatusBadge>
                  </TableCell>
                  <TableCell className="space-y-1 text-right">
                    <Button variant="outline" className="min-h-11" asChild>
                      <a href={`/logistics/manifests/${m.id}/pdf`} target="_blank" rel="noopener">
                        {t("printManifest")}
                      </a>
                    </Button>
                    {canDispatch && m.status === "draft" ? (
                      <Button
                        type="button"
                        className="min-h-11"
                        disabled={pending}
                        onClick={() => {
                          setError(null);
                          startTransition(async () => {
                            const res = await handoverManifestAction({ manifestId: m.id, idempotencyKey: newIdempotencyKey() });
                            if (!res.ok) setError(message(res));
                            else router.refresh();
                          });
                        }}
                      >
                        {t("markHandover")}
                      </Button>
                    ) : null}
                    <span className="block text-xs text-muted-foreground tabular-nums">
                      {formatDateTime(m.createdAt, locale, timeZone)}
                    </span>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}