import Link from "next/link";
import { useTranslations } from "next-intl";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { ListRefusal } from "@/lib/search/page";
import { SHOW_ALL } from "@/lib/search/ui";

/** Instead of a list whose link holds a filter that is not valid or not for this role. */
export function ListRefused({ reason, href }: { reason: ListRefusal; href: string }) {
  const t = useTranslations("search.refused");
  return (
    <Alert variant="destructive" className="space-y-3">
      <p>{t(reason)}</p>
      <Button variant="outline" className="min-h-11" asChild>
        <Link href={`${href}${href.includes("?") ? "&" : "?"}${SHOW_ALL}=1`}>{t("open")}</Link>
      </Button>
    </Alert>
  );
}
