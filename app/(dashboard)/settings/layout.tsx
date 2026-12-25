import { getTranslations } from "next-intl/server";

import { SettingsNav } from "@/components/settings/settings-nav";
import { can, type Permission } from "@/lib/auth/rbac";
import { getServerSessionContext } from "@/lib/auth/server";

const ITEMS: { href: string; key: "workspace" | "taxRates" | "team" | "billing" | "auditLog"; permission: Permission }[] = [
  { href: "/settings", key: "workspace", permission: "settings.view" },
  { href: "/settings/tax", key: "taxRates", permission: "settings.view" },
  { href: "/settings/team", key: "team", permission: "members.view" },
  { href: "/settings/billing", key: "billing", permission: "billing.manage" },
  { href: "/settings/audit-log", key: "auditLog", permission: "audit.read" },
];

/** Navigation only — each page enforces its own permission (and returns HTTP 403). */
export default async function SettingsLayout({ children }: { children: React.ReactNode }) {
  const [session, t, tNav] = await Promise.all([
    getServerSessionContext(),
    getTranslations("settings"),
    getTranslations("nav"),
  ]);
  const items = ITEMS.filter((i) => can(session.role, i.permission)).map((i) => ({ href: i.href, label: tNav(i.key) }));
  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      <header className="space-y-1">
        <p className="text-xl font-semibold tracking-tight">{t("title")}</p>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </header>
      {items.length > 0 ? <SettingsNav items={items} label={t("title")} /> : null}
      {children}
    </div>
  );
}
