"use client";

import { useTranslations } from "next-intl";

import { Alert } from "@/components/ui/alert";
import type { CsvRejection } from "@/lib/reconciliation/dto";

const SHOWN = 8;

/** Why an import file was refused: the file-level reason, then the first bad cells by row and column. */
export function CsvRejectionAlert({ rejection }: { rejection: CsvRejection }) {
  const t = useTranslations("reconciliation");
  const known = rejection.fileError && t.has(`csvError.${rejection.fileError}` as "csvError.malformed");
  return (
    <Alert variant="destructive">
      <p>{known ? t(`csvError.${rejection.fileError}` as "csvError.malformed") : t("csvRejected")}</p>
      {rejection.detail ? <p className="font-mono text-xs">{rejection.detail}</p> : null}
      {rejection.rowErrors.length > 0 ? (
        <ul className="mt-1 text-xs tabular-nums">
          {rejection.rowErrors.slice(0, SHOWN).map((e) => (
            <li key={`${e.row}-${e.field}-${e.code}`}>{t("csvRowError", { row: e.row, field: e.field, code: t.has(`csvCode.${e.code}` as "csvCode.required") ? t(`csvCode.${e.code}` as "csvCode.required") : e.code })}</li>
          ))}
          {rejection.rowErrors.length > SHOWN ? <li>{t("csvMoreErrors", { count: rejection.rowErrors.length - SHOWN })}</li> : null}
        </ul>
      ) : null}
    </Alert>
  );
}
