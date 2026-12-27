"use client";

import { Save, Star, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";

import { deleteSavedSearchAction, listSavedSearchesAction, setDefaultSavedSearchAction } from "@/app/(dashboard)/search/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { toastError, toastSuccess } from "@/components/ui/toaster";
import type { ActionResult } from "@/lib/db/errors";
import type { SavedSearch } from "@/lib/search/saved-searches";
import { searchToParams, type SearchState } from "@/lib/search/state";
import { sameSearch } from "@/lib/search/ui";
import { cn } from "@/lib/utils";

import { columnOf, keepFocusIn, PanelColumn, ROW } from "./panel-parts";
import { settle } from "./settle";
import type { ListSearch } from "./use-list-search";

const ICON = "inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8 sm:min-w-8 [&_svg]:size-4";

type Load = { status: "loading" } | { status: "failed"; message: string } | { status: "ready"; items: SavedSearch[] };

export function FavoritesColumn({ search, state, onOpen, onSave }: { search: ListSearch; state: SearchState; onOpen: (next: SearchState) => void; onSave: () => void }) {
  const t = useTranslations("search");
  const tErrors = useTranslations("errors");
  const router = useRouter();
  const message = useActionMessage();
  const { listKey, view } = search;
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const alive = useRef(true);
  const box = useRef<HTMLDivElement>(null);

  const read = useCallback(async () => {
    const result = await settle(listSavedSearchesAction(listKey));
    if (!alive.current) return;
    if (!result) return setLoad({ status: "failed", message: tErrors("noReply") });
    setLoad(result.ok ? { status: "ready", items: result.data.filter((s) => s.view === view) } : { status: "failed", message: message(result) });
  }, [listKey, view, message, tErrors]);

  useEffect(() => {
    alive.current = true;
    // The panel fetches its own favourites when it opens: the list page never waits for them.
    void read();
    return () => {
      alive.current = false;
    };
  }, [read]);

  async function run(action: () => Promise<ActionResult>, done: string) {
    const column = box.current && columnOf(box.current);
    setBusy(true);
    const result = await settle(action());
    if (!result) toastError(tErrors("noReply"));
    else if (result.ok) toastSuccess(done);
    else toastError(message(result));
    // Also after a refusal: a stale row is replaced by what the server has now.
    await read();
    if (alive.current) {
      setBusy(false);
      setConfirming(null);
      keepFocusIn(column);
    }
    if (result?.ok) router.refresh();
  }

  const canSave = searchToParams(listKey, state).size > 0;
  return (
    <PanelColumn title={t("favorites")} icon={<Star aria-hidden="true" />}>
      <button type="button" data-nav className={cn(ROW, "font-medium")} disabled={!canSave} onClick={onSave}>
        <Save aria-hidden="true" className="size-4 shrink-0" />
        {t("save")}
      </button>
      {canSave ? null : <p className="px-2 text-xs text-muted-foreground">{t("saveHint")}</p>}
      <div ref={box} className="space-y-1 border-t pt-2" aria-busy={load.status === "loading" || busy}>
        {load.status === "loading" ? (
          <>
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </>
        ) : null}
        {load.status === "failed" ? (
          <Alert variant="destructive">
            <p>{t("favoritesFailed")} {load.message}</p>
            <Button type="button" variant="outline" className="mt-2 min-h-11 cursor-pointer sm:min-h-8" onClick={() => { setLoad({ status: "loading" }); void read(); }}>{t("retry")}</Button>
          </Alert>
        ) : null}
        {load.status === "ready" && !load.items.length ? <p className="px-2 text-sm text-muted-foreground">{t("noFavorites")}</p> : null}
        {load.status === "ready" && load.items.length ? (
          <ul>
            {load.items.map((item) => {
              const on = item.search !== null && sameSearch(listKey, item.search, state);
              const notes = [item.isDefault ? t("default") : null, item.ownerName ? t("sharedBy", { name: item.ownerName }) : item.isShared ? t("shared") : null].filter(Boolean);
              return (
                <li key={item.id}>
                  <div className="flex items-center gap-1">
                    <button
                      type="button" data-nav className={cn(ROW, "min-w-0 flex-1", on && "bg-muted")} aria-pressed={on} disabled={!item.search}
                      aria-describedby={item.blocked ? `${item.id}-blocked` : undefined} onClick={() => item.search && onOpen(item.search)}
                    >
                      <span className="min-w-0 py-1">
                        <span className="block truncate">{item.name}</span>
                        {notes.length ? <span className="block truncate text-xs text-muted-foreground">{notes.join(" · ")}</span> : null}
                      </span>
                    </button>
                    {item.isOwner && (item.search || item.isDefault) ? (
                      <button
                        type="button" className={ICON} disabled={busy} aria-pressed={item.isDefault}
                        aria-label={t(item.isDefault ? "dropDefault" : "makeDefault", { name: item.name })}
                        onClick={() => void run(() => setDefaultSavedSearchAction({ id: item.id, expectedUpdatedAt: item.updatedAt, isDefault: !item.isDefault }), item.isDefault ? t("defaultCleared") : t("defaultSet", { name: item.name }))}
                      >
                        <Star aria-hidden="true" className={cn(item.isDefault && "fill-current text-foreground")} />
                      </button>
                    ) : null}
                    {item.canDelete ? (
                      <button
                        type="button" className={ICON} disabled={busy} aria-label={t("delete", { name: item.name })}
                        onClick={() => (item.isShared ? setConfirming(item.id) : void run(() => deleteSavedSearchAction({ id: item.id, expectedUpdatedAt: item.updatedAt }), t("deleted")))}
                      >
                        <Trash2 aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                  {item.blocked ? <p id={`${item.id}-blocked`} className="px-2 pb-1 text-xs text-muted-foreground">{t(`blocked.${item.blocked}`)}</p> : null}
                  {confirming === item.id ? (
                    <div role="alertdialog" aria-label={t("deleteShared", { name: item.name })} className="space-y-2 rounded-md border p-2">
                      <p className="text-sm">{t("deleteShared", { name: item.name })}</p>
                      <div className="flex flex-wrap gap-2">
                        <Button type="button" variant="destructive" autoFocus disabled={busy} className="min-h-11 cursor-pointer sm:min-h-8" onClick={() => void run(() => deleteSavedSearchAction({ id: item.id, expectedUpdatedAt: item.updatedAt }), t("deleted"))}>
                          {t("deleteYes")}
                        </Button>
                        <Button type="button" variant="outline" disabled={busy} className="min-h-11 cursor-pointer sm:min-h-8" onClick={(e) => { keepFocusIn(columnOf(e.currentTarget)); setConfirming(null); }}>{t("cancel")}</Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </PanelColumn>
  );
}
