import { getLocale, getTranslations } from "next-intl/server";

import { TeamManager } from "@/components/settings/team-manager";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { formatDate } from "@/lib/format";
import { getTeam } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

export default async function TeamSettingsPage() {
  const session = await requirePagePermission("members.view", "/settings/team");
  const [team, locale, t] = await Promise.all([getTeam(), getLocale(), getTranslations("team")]);
  return (
    <section className="space-y-4" aria-labelledby="team-title">
      <div className="space-y-1">
        <h1 id="team-title" className="text-base font-semibold">
          {t("title")}
        </h1>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>
      <TeamManager
        canManage={can(session.role, "members.manage")}
        members={team.members.map((m) => ({
          membershipId: m.membershipId,
          email: m.email,
          fullName: m.fullName,
          role: m.role,
          joinedLabel: formatDate(m.joinedAt, locale),
          isSelf: m.userId === session.userId,
        }))}
        invitations={team.invitations.map((i) => ({
          id: i.id,
          email: i.email,
          role: i.role,
          expiresLabel: formatDate(i.expiresAt, locale),
        }))}
      />
    </section>
  );
}
