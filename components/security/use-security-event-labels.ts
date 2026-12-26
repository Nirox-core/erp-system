"use client";

import { useTranslations } from "next-intl";
import { useMemo } from "react";

import type { SecurityEvent, SecurityEventCategory } from "@/lib/security/event-types";

type Group = "action" | "step" | "limitedBy" | "documentType" | "reason" | "actorType" | "record";

/** Words for stored codes. A code without a translation (free text, a new kind) is shown as it is. */
export function useSecurityEventLabels() {
  const t = useTranslations("securityEvents");
  const tRoles = useTranslations("roles");
  return useMemo(() => {
    const word = (group: Group, code: string): string => {
      const key = `${group}.${code}` as "step.sign_in";
      return /^[a-z0-9_]+$/i.test(code) && t.has(key) ? t(key) : code;
    };
    const action = (code: string): string => {
      const text = word("action", code.replaceAll(".", "_"));
      return text === code.replaceAll(".", "_") ? code : text;
    };
    return {
      word,
      action,
      category: (code: SecurityEventCategory) => t(`category.${code}`),
      role: (code: string) => (tRoles.has(code as "viewer") ? tRoles(code as "viewer") : code),
      person: (event: Pick<SecurityEvent, "actorEmail" | "accountEmail" | "actorType" | "category">) =>
        event.actorEmail ?? event.accountEmail ?? (event.category === "sign_in" ? t("unknownAccount") : word("actorType", event.actorType)),
    };
  }, [t, tRoles]);
}
