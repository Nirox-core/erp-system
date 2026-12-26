"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { createCombinedPickListAction } from "@/app/(dashboard)/logistics/pick-lists/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionCall } from "@/components/settings/use-action-call";
import { useActionMessage } from "@/components/settings/use-action-message";
import { orderStatusTone, StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { channelKey, orderStatusKey } from "@/lib/i18n-keys";
import type { PickListProblem, ReadyOrder } from "@/lib/logistics/pick-pack-dto";
import { PICK_LIST_MAX_ORDERS } from "@/lib/logistics/pick-pack-schemas";

export type PickLocation = { id: string; code: string; name: string };

const REASONS = ["order_missing", "order_not_pickable", "warehouse_mismatch", "stock_not_reserved", "already_in_pick_list"] as const;
const isReason = (v: string): v is (typeof REASONS)[number] => (REASONS as readonly string[]).includes(v);

/** One pick list for the ticked orders. With `onLocation` the page loads the orders of the other location; without it the orders are fixed. */
export function PickListCreateSheet({
  orders,
  more = false,
  preselect,
  locations,
  location: initialLocation,
  onLocation,
  onClose,
}: {
  orders: ReadyOrder[];
  more?: boolean;
  preselect: boolean;
  locations: PickLocation[];
  location: string;
  onLocation?: (id: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations("pickLists");
  const tOrders = useTranslations("orders");
  const tChannels = useTranslations("channels");
  const message = useActionMessage();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [loading, startLoading] = useTransition();
  const [location, setLocation] = useState(initialLocation);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(preselect ? orders.map((o) => o.orderId) : []));
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<PickListProblem[]>([]);
  const call = useActionCall(setError);
  const answer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The button sits below up to 100 orders; the refusal is at the top.
    if (error) answer.current?.focus();
  }, [error]);
  // One key per selection: sending the same selection again after a lost reply returns the same list.
  const key = useRef(newIdempotencyKey());

  function choose(next: ReadonlySet<string>) {
    setChosen(next);
    setError(null);
    setProblems([]);
    key.current = newIdempotencyKey();
  }
  function toggle(id: string) {
    const next = new Set(chosen);
    if (!next.delete(id)) next.add(id);
    choose(next);
  }
  function changeLocation(id: string) {
    setLocation(id);
    choose(onLocation ? new Set() : chosen);
    if (onLocation) startLoading(() => onLocation(id));
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setProblems([]);
    startTransition(async () => {
      const result = await call(() => createCombinedPickListAction({ warehouseId: location, orderIds: [...chosen], idempotencyKey: key.current }));
      if (!result) return;
      if (!result.ok) {
        setError(message(result));
        setProblems(result.orders ?? []);
        return;
      }
      router.push(`/logistics/pick-lists/${result.data.pickListId}`);
    });
  }

  const tooMany = chosen.size > PICK_LIST_MAX_ORDERS;
  const allChosen = orders.length > 0 && chosen.size === orders.length;
  return (
    <Sheet open onOpenChange={(next) => !next && !pending && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader className="pr-14">
          <SheetTitle>{t("new")}</SheetTitle>
          <SheetDescription>{t("createHint")}</SheetDescription>
        </SheetHeader>
        {error ? (
          <Alert ref={answer} tabIndex={-1} variant="destructive" className="mt-4 scroll-mt-4 space-y-2 focus:outline-none">
            <p>{error}</p>
            {problems.length > 0 ? (
              <>
                <p className="font-medium">{t("problemsTitle")}</p>
                <ul className="space-y-1">
                  {problems.map((p) => (
                    <li key={p.orderId}>
                      <span className="break-all font-mono tabular-nums">{p.orderNumber ?? t("unknownOrder")}</span>
                      {isReason(p.reason) ? <> · {t(`reason.${p.reason}`)}</> : null}
                    </li>
                  ))}
                </ul>
                {problems.length < chosen.size ? (
                  <Button type="button" variant="outline" className="min-h-11 cursor-pointer text-foreground" onClick={() => choose(new Set([...chosen].filter((id) => !problems.some((p) => p.orderId === id))))}>
                    {t("leaveOut")}
                  </Button>
                ) : null}
              </>
            ) : null}
          </Alert>
        ) : null}
        <form onSubmit={submit} className="mt-4">
          <fieldset disabled={pending || loading} className="min-w-0 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="pick-location">{t("createLocation")}</Label>
              <NativeSelect id="pick-location" className="min-h-11" value={location} onChange={(e) => changeLocation(e.target.value)}>
                {locations.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
              </NativeSelect>
            </div>
            <fieldset className="min-w-0 space-y-2">
              <legend className="text-sm font-medium">{t("createOrders")}</legend>
              {orders.length === 0 ? (
                <p className="rounded-md border p-3 text-sm text-muted-foreground">{t("noneReady")}</p>
              ) : (
                <>
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 text-sm">
                    <input type="checkbox" className="size-5" checked={allChosen} onChange={() => choose(new Set(allChosen ? [] : orders.map((o) => o.orderId)))} />
                    {t("selectAll")}
                  </label>
                  <ul className="divide-y rounded-md border">
                    {orders.map((o) => (
                      <li key={o.orderId}>
                        <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 text-sm">
                          <input type="checkbox" className="size-5 shrink-0" checked={chosen.has(o.orderId)} onChange={() => toggle(o.orderId)} />
                          <span className="min-w-0 flex-1">
                            <span className="break-all font-mono tabular-nums">{o.orderNumber}</span>
                            <span className="block text-xs text-muted-foreground">{o.storeName ?? tChannels(channelKey(o.channel))}</span>
                          </span>
                          <StatusBadge tone={orderStatusTone(o.status)}>{tOrders(`status.${orderStatusKey(o.status)}`)}</StatusBadge>
                        </label>
                      </li>
                    ))}
                  </ul>
                  {more ? <p className="text-xs tabular-nums text-muted-foreground">{t("moreReady")}</p> : null}
                </>
              )}
            </fieldset>
            {tooMany ? <p role="alert" className="text-sm text-destructive">{t("tooMany")}</p> : null}
            <p role="status" className="text-sm tabular-nums text-muted-foreground">{t("selected", { count: chosen.size })}</p>
            <Button type="submit" className="min-h-11 w-full cursor-pointer" disabled={chosen.size === 0 || tooMany || !location}>{pending ? t("creating") : t("create")}</Button>
          </fieldset>
        </form>
      </SheetContent>
    </Sheet>
  );
}
