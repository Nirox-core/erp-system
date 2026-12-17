import { Boxes } from "lucide-react";
import { getTranslations } from "next-intl/server";

export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  const t = await getTranslations("common");
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-muted/40 px-4 py-10">
      <div className="mb-6 flex items-center gap-2 text-sm font-semibold">
        <span className="flex size-8 items-center justify-center rounded-md bg-primary text-primary-foreground">
          <Boxes className="size-4" aria-hidden="true" />
        </span>
        {t("appName")}
      </div>
      <main className="w-full max-w-sm">{children}</main>
    </div>
  );
}
