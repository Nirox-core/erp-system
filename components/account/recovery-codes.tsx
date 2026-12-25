"use client";

import { Copy, Download } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/** Ten new recovery codes. They exist only in this component's props: leaving it loses them, so leaving takes a tick. */
export function RecoveryCodes({ codes, email, doneLabel, onDone }: { codes: string[]; email: string; doneLabel: string; onDone: () => void }) {
  const t = useTranslations("account.codes");
  const tCommon = useTranslations("common");
  const heading = useRef<HTMLHeadingElement>(null);
  const [saved, setSaved] = useState(false);
  const [copy, setCopy] = useState<"copied" | "copyFailed" | null>(null);

  useEffect(() => heading.current?.focus(), []);

  async function copyAll() {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      setCopy("copied");
    } catch {
      setCopy("copyFailed"); // blocked by the browser: the message offers the other ways
    }
  }

  function download() {
    const content = t("file", { app: tCommon("appName"), email, date: new Date().toISOString().slice(0, 10), codes: codes.join("\n") });
    const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "recovery-codes.txt";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  return (
    <section aria-labelledby="recovery-codes-title" className="space-y-4">
      <div className="space-y-1">
        <h2 id="recovery-codes-title" ref={heading} tabIndex={-1} className="text-base font-semibold outline-none">
          {t("title")}
        </h2>
        <p className="text-sm text-muted-foreground">{t("body")}</p>
      </div>
      <Alert className="border-amber-600/40 text-amber-800 dark:text-amber-300">{t("once")}</Alert>
      <ul aria-label={t("list")} className="grid grid-cols-1 gap-x-2 gap-y-2 rounded-md border bg-muted/40 px-2 py-4 font-mono text-xs tabular-nums min-[380px]:grid-cols-2">
        {codes.map((code) => (
          <li key={code} className="whitespace-nowrap text-center">
            {code}
          </li>
        ))}
      </ul>
      <div className="grid grid-cols-2 gap-2">
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={copyAll}>
          <Copy aria-hidden="true" />
          {copy === "copied" ? t("copied") : t("copy")}
        </Button>
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={download}>
          <Download aria-hidden="true" />
          {t("download")}
        </Button>
      </div>
      <p role="status" className={copy === "copyFailed" ? "text-sm text-destructive" : "sr-only"}>
        {copy ? t(copy) : ""}
      </p>
      <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="size-5 shrink-0 cursor-pointer accent-primary" />
        {t("saved")}
      </label>
      <Button type="button" className="min-h-11 w-full cursor-pointer" disabled={!saved} onClick={onDone}>
        {doneLabel}
      </Button>
    </section>
  );
}
