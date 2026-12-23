"use client";

import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition } from "react";

import { subscribePushAction, unsubscribePushAction } from "@/app/(dashboard)/settings/notifications/actions";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useActionErrorToast } from "@/components/ui/toaster";

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

export function PushEnrollmentCard({
  publicKey,
  subscriptions,
}: {
  publicKey: string | null;
  subscriptions: { id: string; endpointHost: string; label: string | null }[];
}) {
  const t = useTranslations("alerts");
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [status, setStatus] = useState<string | null>(null);

  const [unsupported, setUnsupported] = useState(false);

  useEffect(() => {
    setUnsupported(!("serviceWorker" in navigator) || !("PushManager" in window));
  }, []);

  function subscribe() {
    if (!publicKey) {
      setStatus(t("pushNoVapid"));
      return;
    }
    startTransition(async () => {
      try {
        if (!("Notification" in window) || !("serviceWorker" in navigator)) {
          setStatus(t("pushUnsupported"));
          return;
        }
        const perm = await Notification.requestPermission();
        if (perm !== "granted") {
          setStatus(t("pushDenied"));
          return;
        }
        let reg = await navigator.serviceWorker.getRegistration();
        if (!reg) reg = await navigator.serviceWorker.register("/sw.js");
        await reg.update();
        reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
        });
        const json = sub.toJSON();
        if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) {
          setStatus(t("pushFailed"));
          return;
        }
        const result = await subscribePushAction({
          endpoint: json.endpoint,
          keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
          label: null,
        });
        if (result.ok) {
          setStatus(t("pushSubscribed"));
          window.location.reload();
        } else reportError(result);
      } catch {
        setStatus(t("pushFailed"));
      }
    });
  }

  function unsubscribe(id: string) {
    startTransition(async () => {
      const result = await unsubscribePushAction({ subscriptionId: id });
      if (result.ok) window.location.reload();
      else reportError(result);
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("pushTitle")}</CardTitle>
        <CardDescription>{t("pushSubtitle")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {unsupported ? <p className="text-sm text-muted-foreground">{t("pushUnsupported")}</p> : null}
        {!publicKey ? <p className="text-sm text-muted-foreground">{t("pushNoVapid")}</p> : null}
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending || !publicKey} onClick={subscribe}>
          {t("pushEnable")}
        </Button>
        {status ? <p className="text-sm text-muted-foreground">{status}</p> : null}
        {subscriptions.length > 0 ? (
          <ul className="divide-y rounded-md border text-sm">
            {subscriptions.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-2 px-3 py-2">
                <span className="min-w-0 truncate tabular-nums text-muted-foreground">{s.label ?? s.endpointHost}</span>
                <Button type="button" size="sm" variant="ghost" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => unsubscribe(s.id)}>
                  {t("pushRemove")}
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  );
}