"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition } from "react";

import {
  createChannelConnectionAction,
  disconnectChannelAction,
  removeChannelConnectionAction,
  rotateChannelCredentialsAction,
  runSandboxSyncAction,
  testChannelConnectionAction,
  updateChannelConnectionAction,
} from "@/app/(dashboard)/integrations/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { ConnectorId, MarketplaceRegion } from "@/adapters/marketplace/types";
import type { ConnectionDTO, ConnectorCatalogEntry } from "@/lib/marketplace/dto";
import { formatDateTime } from "@/lib/format";

import { ChannelLabel } from "./channel-label";
import { ConnectionStatusBadge } from "./connection-status-badge";

type Warehouse = { id: string; code: string; name: string };

function idempotencyKey(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export function ConnectionDrawer({
  open,
  mode,
  connector,
  connection,
  warehouses,
  canManage,
  sandboxWorkspace,
  onClose,
}: {
  open: boolean;
  mode: "create" | "edit" | "closed";
  connector: ConnectorCatalogEntry | null;
  connection: ConnectionDTO | null;
  warehouses: Warehouse[];
  canManage: boolean;
  sandboxWorkspace: boolean;
  onClose: () => void;
}) {
  const t = useTranslations("integrations");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[] | undefined>>({});
  const [region, setRegion] = useState<string>(connector?.regions[0] ?? "IN");
  const [connMode, setConnMode] = useState<"sandbox" | "live">("sandbox");
  const [credVersion, setCredVersion] = useState(0);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSuccess(null);
    setFieldErrors({});
    if (mode === "create" && connector) {
      setRegion(connector.regions[0] ?? "IN");
      setConnMode(connector.id === "sandbox_simulator" ? "sandbox" : sandboxWorkspace ? "sandbox" : "live");
    }
    if (mode === "edit" && connection) {
      setRegion(connection.region);
      setConnMode(connection.mode);
    }
  }, [open, mode, connector, connection, sandboxWorkspace]);

  const sheetKey = mode === "create" ? `new-${connector?.id ?? "none"}` : (connection?.id ?? "closed");

  function onSaveSettings(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canManage) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    setSuccess(null);
    setFieldErrors({});
    startTransition(async () => {
      if (mode === "create") {
        if (!connector) return;
        const credentials: Record<string, string> = {};
        for (const field of connector.credentialFields) {
          const v = fd.get(`cred_${field.key}`);
          if (typeof v === "string" && v.trim()) credentials[field.key] = v.trim();
        }
        const res = await createChannelConnectionAction({
          connectorId: connector.id,
          region: region as MarketplaceRegion,
          mode: connMode,
          displayName: String(fd.get("displayName") ?? "").trim() || undefined,
          credentials: Object.keys(credentials).length ? credentials : undefined,
          bufferStock: Number(fd.get("bufferStock") ?? 0),
          maxListingQty: fd.get("maxListingQty") ? Number(fd.get("maxListingQty")) : null,
          inventorySyncEnabled: fd.get("inventorySyncEnabled") === "on",
          stockWarehouseIds: fd.getAll("stockWarehouseIds").map(String),
        });
        if (!res.ok) {
          if (res.fieldErrors) setFieldErrors(res.fieldErrors);
          setError(message(res));
          return;
        }
        setSuccess(tCommon("saved"));
        router.refresh();
        onClose();
        return;
      }
      if (!connection) return;
      const res = await updateChannelConnectionAction({
        connectionId: connection.id,
        displayName: String(fd.get("displayName") ?? "").trim() || null,
        bufferStock: Number(fd.get("bufferStock") ?? connection.bufferStock),
        maxListingQty: fd.get("maxListingQty") ? Number(fd.get("maxListingQty")) : null,
        inventorySyncEnabled: fd.get("inventorySyncEnabled") === "on",
        stockWarehouseIds: fd.getAll("stockWarehouseIds").map(String),
        expectedUpdatedAt: connection.updatedAt,
      });
      if (!res.ok) {
        if (res.fieldErrors) setFieldErrors(res.fieldErrors);
        setError(message(res));
        return;
      }
      setSuccess(tCommon("saved"));
      router.refresh();
    });
  }

  function onRotateCredentials(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canManage || !connection || !connector) return;
    const fd = new FormData(e.currentTarget);
    const credentials: Record<string, string> = {};
    for (const field of connector.credentialFields) {
      const v = fd.get(`rotate_${field.key}`);
      if (typeof v === "string" && v.trim()) credentials[field.key] = v.trim();
    }
    setError(null);
    startTransition(async () => {
      const res = await rotateChannelCredentialsAction({
        connectionId: connection.id,
        credentials,
        expectedUpdatedAt: connection.updatedAt,
      });
      if (!res.ok) {
        if (res.fieldErrors) setFieldErrors(res.fieldErrors);
        setError(message(res));
        return;
      }
      setCredVersion((v) => v + 1);
      setSuccess(t("credentialsRotated"));
      router.refresh();
    });
  }

  function onTest() {
    if (!connection) return;
    setError(null);
    startTransition(async () => {
      const res = await testChannelConnectionAction({ connectionId: connection.id, idempotencyKey: idempotencyKey() });
      if (!res.ok) setError(message(res));
      else {
        setSuccess(t("testQueued"));
        router.refresh();
      }
    });
  }

  function onSandboxSync() {
    if (!connection) return;
    setError(null);
    startTransition(async () => {
      const res = await runSandboxSyncAction();
      if (!res.ok) setError(message(res));
      else {
        setSuccess(t("sandboxSyncDone", { claimed: res.data.claimed, succeeded: res.data.succeeded }));
        router.refresh();
      }
    });
  }

  function onDisconnect() {
    if (!connection) return;
    if (!window.confirm(t("confirmDisconnect"))) return;
    setError(null);
    startTransition(async () => {
      const res = await disconnectChannelAction({ connectionId: connection.id });
      if (!res.ok) setError(message(res));
      else {
        router.refresh();
        onClose();
      }
    });
  }

  function onRemove() {
    if (!connection) return;
    if (!window.confirm(t("confirmRemove"))) return;
    setError(null);
    startTransition(async () => {
      const res = await removeChannelConnectionAction({ connectionId: connection.id });
      if (!res.ok) setError(message(res));
      else {
        router.refresh();
        onClose();
      }
    });
  }

  const readOnly = !canManage || mode === "closed";

  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent key={sheetKey} className="flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        <SheetHeader className="shrink-0 border-b px-6 py-4 pr-14">
          <SheetTitle className="pr-8 text-base">
            {mode === "create" && connector ? (
              <ChannelLabel channel={connector.family} region={region} connectorId={connector.id} />
            ) : connection ? (
              <ChannelLabel channel={connection.channel} region={connection.region} connectorId={connection.connectorId} />
            ) : (
              t("connectionDrawer")
            )}
          </SheetTitle>
          <SheetDescription className="pr-8">
            {mode === "create" ? t("connectionCreateHint") : connection?.displayName ?? t("connectionEditHint")}
          </SheetDescription>
          {connection ? <ConnectionStatusBadge status={connection.status} mode={connection.mode} /> : null}
        </SheetHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          {error ? (
            <Alert variant="destructive" className="mb-3">
              {error}
            </Alert>
          ) : null}
          {success ? (
            <Alert variant="success" className="mb-3">
              {success}
            </Alert>
          ) : null}
          {Object.keys(fieldErrors).length > 0 ? (
            <Alert variant="destructive" className="mb-3">
              <ul className="list-disc pl-4 text-xs">
                {Object.entries(fieldErrors).map(([k, msgs]) =>
                  (msgs ?? []).map((m) => (
                    <li key={`${k}-${m}`}>
                      {k}: {m}
                    </li>
                  ))
                )}
              </ul>
            </Alert>
          ) : null}

          {mode === "edit" && connection && canManage && connection.credentialPreview ? (
            <div className="mb-4 space-y-2 rounded-md border p-3 text-sm">
              <p className="font-medium">{t("credentialPreview")}</p>
              <ul className="space-y-1 font-mono text-xs tabular-nums">
                {Object.entries(connection.credentialPreview).map(([k, v]) => (
                  <li key={k}>
                    <span className="text-muted-foreground">{k}: </span>
                    {v}
                  </li>
                ))}
              </ul>
              {connection.credentialsUpdatedAt ? (
                <p className="text-xs text-muted-foreground tabular-nums">
                  {t("credentialsUpdated", { when: formatDateTime(connection.credentialsUpdatedAt) })}
                </p>
              ) : null}
            </div>
          ) : null}

          <form onSubmit={onSaveSettings} className="space-y-4">
            <fieldset disabled={readOnly || pending} className="space-y-4">
              {mode === "create" && connector ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="conn-region">{t("fieldRegion")}</Label>
                    <NativeSelect id="conn-region" value={region} onChange={(e) => setRegion(e.target.value)} className="min-h-11 w-full">
                      {connector.regions.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </NativeSelect>
                  </div>
                  {connector.id !== "sandbox_simulator" ? (
                    <div className="space-y-1.5">
                      <Label htmlFor="conn-mode">{t("fieldMode")}</Label>
                      <NativeSelect
                        id="conn-mode"
                        value={connMode}
                        onChange={(e) => setConnMode(e.target.value as "sandbox" | "live")}
                        className="min-h-11 w-full"
                      >
                        <option value="sandbox">{t("modeSandbox")}</option>
                        <option value="live">{t("modeLive")}</option>
                      </NativeSelect>
                    </div>
                  ) : null}
                  {connMode === "live" && connector.credentialFields.length > 0 ? (
                    <div className="space-y-3 rounded-md border p-3">
                      <p className="text-sm font-medium">{t("credentialsTitle")}</p>
                      {connector.credentialFields.map((field) => (
                        <div key={field.key} className="space-y-1.5">
                          <Label htmlFor={`cred-${field.key}`}>{field.key}</Label>
                          <Input
                            id={`cred-${field.key}`}
                            name={`cred_${field.key}`}
                            type={field.secret ? "password" : "text"}
                            autoComplete="off"
                            className="min-h-11 font-mono text-sm"
                            required
                          />
                        </div>
                      ))}
                    </div>
                  ) : null}
                </>
              ) : null}

              <div className="space-y-1.5">
                <Label htmlFor="displayName">{t("fieldDisplayName")}</Label>
                <Input
                  id="displayName"
                  name="displayName"
                  defaultValue={connection?.displayName ?? ""}
                  className="min-h-11"
                  maxLength={80}
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="bufferStock">{t("fieldBufferStock")}</Label>
                  <Input
                    id="bufferStock"
                    name="bufferStock"
                    type="number"
                    min={0}
                    defaultValue={connection?.bufferStock ?? 0}
                    className="min-h-11 tabular-nums"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="maxListingQty">{t("fieldMaxListingQty")}</Label>
                  <Input
                    id="maxListingQty"
                    name="maxListingQty"
                    type="number"
                    min={1}
                    defaultValue={connection?.maxListingQty ?? ""}
                    className="min-h-11 tabular-nums"
                  />
                </div>
              </div>
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name="inventorySyncEnabled"
                  defaultChecked={connection?.inventorySyncEnabled ?? true}
                  className="size-4"
                />
                {t("fieldInventorySync")}
              </label>
              {warehouses.length > 0 ? (
                <fieldset className="space-y-2 rounded-md border p-3">
                  <legend className="px-1 text-sm font-medium">{t("fieldStockWarehouses")}</legend>
                  {warehouses.map((w) => (
                    <label key={w.id} className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        name="stockWarehouseIds"
                        value={w.id}
                        defaultChecked={connection?.stockWarehouseIds.includes(w.id)}
                        className="size-4"
                      />
                      <span className="font-mono tabular-nums">{w.code}</span>
                      <span className="text-muted-foreground">{w.name}</span>
                    </label>
                  ))}
                </fieldset>
              ) : null}

              {canManage ? (
                <Button type="submit" className="min-h-11 w-full" disabled={pending}>
                  {pending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                  {mode === "create" ? t("connectChannel") : tCommon("save")}
                </Button>
              ) : null}
            </fieldset>
          </form>

          {mode === "edit" && connection && canManage && connector && connector.credentialFields.length > 0 && connection.mode === "live" ? (
            <form key={credVersion} onSubmit={onRotateCredentials} className="mt-6 space-y-3 border-t pt-4">
              <p className="text-sm font-medium">{t("rotateCredentials")}</p>
              <fieldset disabled={pending} className="space-y-3">
                {connector.credentialFields.map((field) => (
                  <div key={field.key} className="space-y-1.5">
                    <Label htmlFor={`rotate-${field.key}`}>{field.key}</Label>
                    <Input
                      id={`rotate-${field.key}`}
                      name={`rotate_${field.key}`}
                      type={field.secret ? "password" : "text"}
                      autoComplete="new-password"
                      className="min-h-11 font-mono text-sm"
                      required
                    />
                  </div>
                ))}
                <Button type="submit" variant="outline" className="min-h-11 w-full">
                  {t("rotateCredentials")}
                </Button>
              </fieldset>
            </form>
          ) : null}

          {mode === "edit" && connection && canManage ? (
            <div className="mt-6 flex flex-col gap-2 border-t pt-4">
              <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={onTest}>
                {t("testConnection")}
              </Button>
              {connection.status === "sandbox" || connection.mode === "sandbox" ? (
                <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={onSandboxSync}>
                  {t("runSandboxSync")}
                </Button>
              ) : null}
              <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={onDisconnect}>
                {t("disconnect")}
              </Button>
              <Button type="button" variant="destructive" className="min-h-11" disabled={pending} onClick={onRemove}>
                {t("removeConnection")}
              </Button>
              <p className="text-xs text-muted-foreground">{t("removeHint")}</p>
            </div>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}