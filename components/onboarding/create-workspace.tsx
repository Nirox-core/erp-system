"use client";

import { Plus } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState, type ComponentProps } from "react";

import { Button } from "@/components/ui/button";

import { OnboardingWizard } from "./onboarding-wizard";

type Props = ComponentProps<typeof OnboardingWizard> & { startOpen: boolean };

/** One button; the four setup steps open only after it is pressed. */
export function CreateWorkspace({ startOpen, ...wizard }: Props) {
  const t = useTranslations("onboarding");
  const [open, setOpen] = useState(startOpen);
  // The button that had the focus is gone: continue at the first field.
  useEffect(() => {
    if (open && !startOpen) document.getElementById("ob-businessName")?.focus();
  }, [open, startOpen]);
  if (!open) {
    return (
      <div className="flex justify-center rounded-lg border bg-background px-4 py-16">
        <Button type="button" className="min-h-11 cursor-pointer" onClick={() => setOpen(true)}>
          <Plus aria-hidden="true" />
          {t("createWorkspace")}
        </Button>
      </div>
    );
  }
  return (
    <section aria-labelledby="create-workspace-title" className="space-y-4">
      <div className="space-y-1">
        <h2 id="create-workspace-title" className="text-base font-semibold">
          {t("title")}
        </h2>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>
      <OnboardingWizard {...wizard} />
    </section>
  );
}
