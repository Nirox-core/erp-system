import { Boxes } from "lucide-react";
import { getTranslations } from "next-intl/server";

export default async function OnboardingLayout({ children }: { children: React.ReactNode }) {
  const t = await getTranslations("common");
  return (
    <div className="min-h-screen bg-muted/40">
      <header className="border-b bg-background">
        <div className="mx-auto flex h-14 max-w-2xl items-center gap-2 px-4 text-sm font-semibold">
          <span className="flex size-8 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Boxes className="size-4" aria-hidden="true" />
          </span>
          {t("appName")}
        </div>
      </header>
      <main id="main" className="mx-auto max-w-2xl px-4 py-8 sm:py-12">
        {children}
      </main>
    </div>
  );
}
