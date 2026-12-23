"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { AiTextIssue, AiUsageOverview } from "@/lib/ai/dto";

import { CreditBalance } from "./credit-balance";
import { useAiMessage } from "./use-ai-message";

export function AiCreditsCard({ overview, issue }: { overview: AiUsageOverview | null; issue: AiTextIssue }) {
  const t = useTranslations("ai");
  const message = useAiMessage();
  return (
    <Card className="shadow-none">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <CardTitle className="text-base">{t("usage.title")}</CardTitle>
        <Button asChild variant="outline" size="sm" className="min-h-11">
          <Link href="/ai/usage">{t("usage.details")}</Link>
        </Button>
      </CardHeader>
      <CardContent>
        {overview ? <CreditBalance balance={overview.balance} /> : issue ? <p className="text-sm text-muted-foreground">{message(issue)}</p> : null}
      </CardContent>
    </Card>
  );
}
