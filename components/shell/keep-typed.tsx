"use client";

import { useTranslations } from "next-intl";
import { Fragment, useEffect, useState, type ReactNode } from "react";

import { Alert } from "@/components/ui/alert";
import { REFRESH_EVENT } from "@/lib/session/refresh-event";

/**
 * For a form that starts over whenever its saved `version` changes. After the Refresh button an edited form stays as it
 * is, with its old version stamp, so saving it is refused as stale instead of undoing a colleague's change. Every
 * other reload (after saving, after a stale answer) starts over as before.
 */
export function KeepTyped({ version, children }: { version: string; children: ReactNode }) {
  const t = useTranslations("common");
  const [seen, setSeen] = useState(children);
  const [shown, setShown] = useState({ version, children });
  const [edited, setEdited] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    const onRefresh = () => setRefreshing(true);
    window.addEventListener(REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(REFRESH_EVENT, onRefresh);
  }, []);

  if (children !== seen) {
    setSeen(children);
    setRefreshing(false);
    if (version === shown.version || !(refreshing && edited)) {
      setShown({ version, children });
      if (version !== shown.version) setEdited(false);
    }
  }

  const markEdited = () => setEdited(true);
  return (
    <div className="space-y-4" onInputCapture={markEdited} onClickCapture={markEdited}>
      {version !== shown.version ? <Alert>{t("changedElsewhere")}</Alert> : null}
      <Fragment key={shown.version}>{shown.children}</Fragment>
    </div>
  );
}
