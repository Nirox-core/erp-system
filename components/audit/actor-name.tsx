import { useTranslations } from "next-intl";

import type { AuditActor } from "@/lib/audit/actor";

/** The person's name (and address, when the reader may see it), or "System" / "Former member" / "Platform support". */
export function ActorName({ actor }: { actor: Pick<AuditActor, "kind" | "name"> & { email?: string | null } }) {
  const t = useTranslations("history");
  if (actor.kind !== "member" || !actor.name) return <span>{t(`actor.${actor.kind === "member" ? "former" : actor.kind}`)}</span>;
  return (
    <span className="[overflow-wrap:anywhere]">
      {actor.name}
      {actor.email ? <span className="break-all text-muted-foreground"> ({actor.email})</span> : null}
    </span>
  );
}
