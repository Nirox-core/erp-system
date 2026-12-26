import { getTranslations } from "next-intl/server";

import { SettingsNav } from "@/components/settings/settings-nav";
import { can, type Permission } from "@/lib/auth/rbac";
import { getServerSessionContext } from "@/lib/auth/server";
import { SECURITY_EVENTS_PATH } from "@/lib/security/event-types";

const ITEMS: { href: string; key: "workspace" | "taxRates" | "team" | "billing" | "auditLog" | "security" | "securityEvents"; permission: Permission | null }[] = [
  { href: "/settings", key: "workspace", permission: null },
  { href: "/settings/security", key: "security", permission: null },
  { href: "/settings/tax", key: "taxRates", permission: "settings.view" },
  { href: "/settings/team", key: "team", permission: "members.view" },
  { href: "/settings/billing", key: "billing", permission: "billing.manage" },
  { href: "/settings/audit-log", key: "auditLog", permission: "audit.read" },
  { href: SECURITY_EVENTS_PATH, key: "securityEvents", permission: "security.events" },
];

/** Navigation only — each page enforces its own permission (and returns HTTP 403). */
export default async function SettingsLayout({ children }: { children: React.ReactNode }) {
  const [session, t, tNav] = await Promise.all([
    getServerSessionContext(),
    getTranslations("settings"),
    getTranslations("nav"),
  ]);
  const items = ITEMS.filter((i) => i.permission === null || can(session.role, i.permission)).map((i) => ({
    href: i.href,
    // Without the workspace settings the first page holds the person's own profile only.
    label: i.key === "workspace" && !can(session.role, "settings.view") ? t("myProfile.title") : tNav(i.key),
  }));
  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      <header className="space-y-1">
        <p className="text-xl font-semibold tracking-tight">{t("title")}</p>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </header>
      <SettingsNav items={items} label={t("title")} />
      {children}
    </div>
  );
}
