"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition } from "react";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { courierCreateSchema, courierUpdateSchema, parseCourierCredentials } from "@/lib/logistics/schemas";
import {
  createCourierConnectionAction,
  deleteCourierConnectionAction,
  disconnectCourierAction,
  reconnectCourierAction,
  rotateCourierCredentialsAction,
  rotateCourierWebhookSecretAction,
  testCourierConnectionAction,
  updateCourierConnectionAction,
} from "@/app/(dashboard)/logistics/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { CourierProviderId, CourierRegion } from "@/adapters/courier/types";
import type { CourierCatalogEntry, CourierConnectionDto } from "@/lib/logistics/dto";
import { formatDateTime } from "@/lib/format";

type Warehouse = { id: string; code: string; name: string };

export function CourierConnectionDrawer({
  open,
  mode,
  catalogEntry,
  connection,
  warehouses,
  canManage,
  sandboxWorkspace,
  publicOrigin,
  onClose,
}: {
  open: boolean;
  mode: "create" | "edit" | "closed";
  catalogEntry: CourierCatalogEntry | null;
  connection: CourierConnectionDto | null;
  warehouses: Warehouse[];
  canManage: boolean;
  sandboxWorkspace: boolean;
  publicOrigin: string;
  onClose: () => void;
}) {
  const t = useTranslations("logistics");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "courier" });
  const keyFields = useFormErrors({ groupKey: "courier-keys" });
  const { clear: clearFields } = fields;
  const { clear: clearKeys } = keyFields;
  const [notice, setNotice] = useState<string | null>(null);
  const [region, setRegion] = useState<string>("IN");
  const [profile, setProfile] = useState<string>("b2c_express");
  const [connMode, setConnMode] = useState<"sandbox" | "live">("sandbox");
  const [credVersion, setCredVersion] = useState(0);
  const [webhookReveal, setWebhookReveal] = useState<{ secret: string; path: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setNotice(null);
    setWebhookReveal(null);
    clearFields();
    clearKeys();
    if (mode === "create" && catalogEntry) {
      setRegion(catalogEntry.regions[0] ?? "IN");
      setProfile(catalogEntry.profiles[0] ?? "b2c_express");
      setConnMode(
        catalogEntry.id === "manual_transport" ? "live" : sandboxWorkspace ? "sandbox" : "live"
      );
    }
    if (mode === "edit" && connection) {
      setRegion(connection.region);
      setProfile(connection.profile);
      setConnMode(connection.sandbox ? "sandbox" : "live");
    }
    // Keyed by ids: router.refresh() hands in new objects, which must not wipe the one-time webhook secret.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, catalogEntry?.id, connection?.id, sandboxWorkspace]);

  const sheetKey = mode === "create" ? `new-${catalogEntry?.id ?? "none"}` : (connection?.id ?? "closed");

  function onSave(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canManage) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    setNotice(null);
      if (mode === "create") {
        if (!catalogEntry) return;
        const credentials: Record<string, string> = {};
        for (const field of catalogEntry.credentialFields) {
          const v = fd.get(`cred_${field.key}`);
          if (typeof v === "string" && v.trim()) credentials[field.key] = v.trim();
        }
        const input: Parameters<typeof createCourierConnectionAction>[0] = {
          provider: catalogEntry.id,
          region: region as CourierRegion,
          profile: profile as "b2c_express" | "b2b_surface",
          mode: catalogEntry.id === "manual_transport" ? "live" : connMode,
          displayName: String(fd.get("displayName") ?? "").trim() || undefined,
          pickupWarehouseId: String(fd.get("pickupWarehouseId") ?? "") || null,
          volumetricDivisor: String(fd.get("volumetricDivisor") ?? "").trim() || undefined,
          volumetricUnit: (String(fd.get("volumetricUnit") ?? "") || undefined) as "cm3_per_kg" | "in3_per_lb" | undefined,
          credentials: Object.keys(credentials).length ? credentials : undefined,
        };
        if (!fields.validate(courierCreateSchema, input)) return;
        if (input.mode === "live") {
          const missing = credentialErrors(catalogEntry.id, credentials);
          if (missing) return fields.show(missing);
        }
        startTransition(async () => {
          const res = await createCourierConnectionAction(input);
          if (!res.ok) {
            // Says where to go instead, so it stays in the drawer rather than under one field.
            setError(res.error === "duplicate" ? fields.say(t("connectionExists")) : fields.report(res));
            return;
          }
          fields.saved();
          router.refresh();
          onClose();
        });
        return;
      }
      if (!connection) return;
      const input = {
        connectionId: connection.id,
        expectedUpdatedAt: connection.updatedAt,
        displayName: String(fd.get("displayName") ?? "").trim() || null,
        pickupWarehouseId: String(fd.get("pickupWarehouseId") ?? "") || null,
        volumetricDivisor: String(fd.get("volumetricDivisor") ?? "").trim(),
        volumetricUnit: String(fd.get("volumetricUnit") ?? "") as "cm3_per_kg" | "in3_per_lb",
      };
      if (!fields.validate(courierUpdateSchema, input)) return;
      startTransition(async () => {
        const res = await updateCourierConnectionAction(input);
        if (!res.ok) {
          setError(fields.report(res));
          return;
        }
        fields.saved();
        router.refresh();
      });
  }

  function rotateCredentials(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canManage || !connection || !catalogEntry) return;
    const fd = new FormData(e.currentTarget);
    const credentials: Record<string, string> = {};
    for (const field of catalogEntry.credentialFields) {
      const v = fd.get(`cred_${field.key}`);
      if (typeof v === "string" && v.trim()) credentials[field.key] = v.trim();
    }
    setError(null);
    const missing = credentialErrors(catalogEntry.id, credentials);
    if (missing) return keyFields.show(missing);
    startTransition(async () => {
      const res = await rotateCourierCredentialsAction({
        connectionId: connection.id,
        expectedUpdatedAt: connection.updatedAt,
        credentials,
      });
      if (!res.ok) {
        setError(keyFields.report(res));
        return;
      }
      setCredVersion((v) => v + 1);
      keyFields.saved();
      setNotice(t("rotateCredentials"));
      router.refresh();
    });
  }

  const secrets = connection?.secrets;

  return (
    <Sheet open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent key={sheetKey} className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader className="pr-14">
          <SheetTitle>{t("courierDrawer")}</SheetTitle>
          <SheetDescription>{catalogEntry?.name ?? connection?.providerName}</SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-3">{error}</Alert> : null}
        {notice ? <Alert variant="success" className="mt-3">{notice}</Alert> : null}

        {mode === "create" && catalogEntry ? (
          <ErrorForm form={fields} onSubmit={onSave} className="mt-4 space-y-3">
            <fieldset disabled={pending} className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="cc-profile">{t("serviceProfile")}</Label>
                <NativeSelect id="cc-profile" data-field="profile" className="min-h-11" value={profile} onChange={(e) => setProfile(e.target.value)}>
                  {catalogEntry.profiles.map((p) => (
                    <option key={p} value={p}>
                      {p === "b2b_surface" ? t("profileB2b") : t("profileB2c")}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              {catalogEntry.regions.length > 1 ? (
                <div className="space-y-1.5">
                  <Label htmlFor="cc-region">{t("region")}</Label>
                  <NativeSelect id="cc-region" data-field="region" className="min-h-11" value={region} onChange={(e) => setRegion(e.target.value)}>
                    {catalogEntry.regions.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </NativeSelect>
                </div>
              ) : null}
              {catalogEntry.id !== "manual_transport" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="cc-mode">{t("mode")}</Label>
                  <NativeSelect id="cc-mode" data-field="mode" className="min-h-11" value={connMode} onChange={(e) => setConnMode(e.target.value as "sandbox" | "live")}>
                    <option value="sandbox">{t("modeSandbox")}</option>
                    <option value="live">{t("modeLive")}</option>
                  </NativeSelect>
                </div>
              ) : null}
              <div className="space-y-1.5">
                <Label htmlFor="cc-display">{t("displayName")}</Label>
                <Input id="cc-display" name="displayName" className="min-h-11" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cc-wh">{t("pickupWarehouse")}</Label>
                <NativeSelect id="cc-wh" name="pickupWarehouseId" className="min-h-11" defaultValue="">
                  <option value="">—</option>
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>{w.code} · {w.name}</option>
                  ))}
                </NativeSelect>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="cc-vol">{t("volumetric")}</Label>
                  <Input id="cc-vol" name="volumetricDivisor" className="min-h-11 tabular-nums" defaultValue={catalogEntry.volumetric.divisor} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cc-vol-u">{t("unit")}</Label>
                  <NativeSelect id="cc-vol-u" name="volumetricUnit" className="min-h-11" defaultValue={catalogEntry.volumetric.unit}>
                    <option value="cm3_per_kg">cm³/kg</option>
                    <option value="in3_per_lb">in³/lb</option>
                  </NativeSelect>
                </div>
              </div>
              {catalogEntry.credentialFields.length > 0 ? (
                <div className="space-y-2 rounded-md border p-3">
                  <p className="text-sm font-medium">{t("credentialPreview")}</p>
                  {catalogEntry.credentialFields.map((f) => (
                    <div key={f.key} className="space-y-1.5">
                      <Label htmlFor={`cred-${f.key}`}>{f.key}</Label>
                      <Input
                        id={`cred-${f.key}`}
                        name={`cred_${f.key}`}
                        data-field={`credentials.${f.key}`}
                        type={f.secret ? "password" : "text"}
                        className="min-h-11"
                        autoComplete="off"
                      />
                    </div>
                  ))}
                </div>
              ) : null}
              <Button type="submit" className="min-h-11 w-full">{pending ? tCommon("saving") : t("connect")}</Button>
            </fieldset>
          </ErrorForm>
        ) : null}

        {mode === "edit" && connection && catalogEntry ? (
          <div className="mt-4 space-y-4">
            <ErrorForm form={fields} onSubmit={onSave} className="space-y-3">
              <fieldset disabled={pending || !canManage} className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="cc-edit-display">{t("displayName")}</Label>
                  <Input id="cc-edit-display" name="displayName" className="min-h-11" defaultValue={connection.displayName ?? ""} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cc-edit-wh">{t("pickupWarehouse")}</Label>
                  <NativeSelect id="cc-edit-wh" name="pickupWarehouseId" className="min-h-11" defaultValue={connection.pickupWarehouseId ?? ""}>
                    <option value="">—</option>
                    {warehouses.map((w) => (
                      <option key={w.id} value={w.id}>{w.code} · {w.name}</option>
                    ))}
                  </NativeSelect>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="cc-vol-e">{t("volumetric")}</Label>
                    <Input id="cc-vol-e" name="volumetricDivisor" className="min-h-11 tabular-nums" defaultValue={connection.volumetricDivisor} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="cc-vol-eu">{t("unit")}</Label>
                    <NativeSelect id="cc-vol-eu" name="volumetricUnit" className="min-h-11" defaultValue={connection.volumetricUnit}>
                      <option value="cm3_per_kg">cm³/kg</option>
                      <option value="in3_per_lb">in³/lb</option>
                    </NativeSelect>
                  </div>
                </div>
                {canManage ? (
                  <Button type="submit" className="min-h-11 w-full">{pending ? tCommon("saving") : tCommon("save")}</Button>
                ) : null}
              </fieldset>
            </ErrorForm>

            {secrets && canManage ? (
              <section className="space-y-2 rounded-md border p-3 text-sm">
                <p className="font-medium">{t("credentialPreview")}</p>
                {Object.entries(secrets.preview).map(([k, v]) => (
                  <p key={k} className="font-mono tabular-nums text-muted-foreground">
                    {k}: {v}
                  </p>
                ))}
                {secrets.credentialsUpdatedAt ? (
                  <p className="text-xs text-muted-foreground">
                    {formatDateTime(secrets.credentialsUpdatedAt, "en", "UTC")}
                  </p>
                ) : null}
              </section>
            ) : null}

            {canManage && catalogEntry.credentialFields.length > 0 ? (
              <ErrorForm form={keyFields} key={credVersion} onSubmit={rotateCredentials} className="space-y-2 rounded-md border p-3">
                <p className="text-sm font-medium">{t("rotateCredentials")}</p>
                <fieldset disabled={pending} className="space-y-2">
                  {catalogEntry.credentialFields.map((f) => (
                    <RotateField key={f.key} field={f} />
                  ))}
                  <Button type="submit" variant="outline" className="min-h-11 w-full">{t("rotateCredentials")}</Button>
                </fieldset>
              </ErrorForm>
            ) : null}

            {canManage && secrets && connection.provider !== "manual_transport" ? (
              <div className="space-y-2">
                <p className="text-sm font-medium">{t("webhookUrl")}</p>
                <p className="break-all font-mono text-xs text-muted-foreground">
                  {publicOrigin}
                  {secrets.webhookPath}
                </p>
                {webhookReveal ? (
                  <Alert className="border-amber-500/50 text-sm">
                    <p className="font-medium">{t("webhookSecretOnce")}</p>
                    <p className="mt-2 font-mono tabular-nums break-all select-all">{webhookReveal.secret}</p>
                  </Alert>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 w-full"
                    disabled={pending}
                    aria-label={t("rotateWebhook")}
                    onClick={() => {
                      if (!connection) return;
                      setError(null);
                      startTransition(async () => {
                        const res = await rotateCourierWebhookSecretAction({
                          connectionId: connection.id,
                          expectedUpdatedAt: connection.updatedAt,
                        });
                        if (!res.ok) {
                          setError(message(res));
                          return;
                        }
                        setWebhookReveal({ secret: res.data.secret, path: res.data.webhookPath });
                        router.refresh();
                      });
                    }}
                  >
                    {pending ? <Loader2 className="size-4 animate-spin" /> : t("rotateWebhook")}
                  </Button>
                )}
              </div>
            ) : null}

            {canManage ? (
              <div className="flex flex-col gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={pending}
                  onClick={() => {
                    if (!connection) return;
                    startTransition(async () => {
                      const res = await testCourierConnectionAction({
                        connectionId: connection.id,
                        idempotencyKey: newIdempotencyKey(),
                      });
                      if (!res.ok) setError(message(res));
                      else {
                        setNotice(t("testConnection"));
                        router.refresh();
                      }
                    });
                  }}
                >
                  {t("testConnection")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={pending}
                  onClick={() => {
                    if (!connection || !window.confirm(t("disconnect"))) return;
                    startTransition(async () => {
                      const res = await disconnectCourierAction({
                        connectionId: connection.id,
                        expectedUpdatedAt: connection.updatedAt,
                      });
                      if (!res.ok) {
                        if (res.detail === "shipments_open") setError(t("shipmentsOpen"));
                        else if (res.detail === "jobs_in_progress") setError(t("jobsInProgress"));
                        else setError(message(res));
                      } else {
                        router.refresh();
                        onClose();
                      }
                    });
                  }}
                >
                  {t("disconnect")}
                </Button>
                {connection.status === "disconnected" && (connection.sandbox || connection.provider === "manual_transport") ? (
                  <Button
                    type="button"
                    className="min-h-11"
                    disabled={pending}
                    onClick={() => {
                      setError(null);
                      startTransition(async () => {
                        const res = await reconnectCourierAction({ connectionId: connection.id, expectedUpdatedAt: connection.updatedAt });
                        if (!res.ok) setError(message(res));
                        else {
                          router.refresh();
                          onClose();
                        }
                      });
                    }}
                  >
                    {t("reconnect")}
                  </Button>
                ) : null}
                {connection.status === "disconnected" ? (
                  <Button
                    type="button"
                    variant="destructive"
                    className="min-h-11"
                    disabled={pending}
                    onClick={() => {
                      if (!connection || !window.confirm(t("deleteConnection"))) return;
                      startTransition(async () => {
                        const res = await deleteCourierConnectionAction({
                          connectionId: connection.id,
                          expectedUpdatedAt: connection.updatedAt,
                        });
                        if (!res.ok) {
                          if (res.detail === "jobs_in_progress") setError(t("jobsInProgress"));
                          else setError(message(res));
                        } else {
                          router.refresh();
                          onClose();
                        }
                      });
                    }}
                  >
                    {t("deleteConnection")}
                  </Button>
                ) : (
                  <p className="text-xs text-muted-foreground">{t("disconnectFirst")}</p>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

/** The server's own check of a carrier's keys, as errors of the key fields. */
function credentialErrors(provider: CourierProviderId, credentials: Record<string, string>): Record<string, string> | null {
  const parsed = parseCourierCredentials(provider, credentials);
  return parsed.ok ? null : Object.fromEntries(Object.entries(parsed.fieldErrors).map(([key, codes]) => [`credentials.${key}`, codes[0]!]));
}

function RotateField({ field }: { field: { key: string; secret: boolean } }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={`rot-${field.key}`}>{field.key}</Label>
      <Input
        id={`rot-${field.key}`}
        name={`cred_${field.key}`}
        data-field={`credentials.${field.key}`}
        type={field.secret ? "password" : "text"}
        className="min-h-11"
        autoComplete="off"
      />
    </div>
  );
}