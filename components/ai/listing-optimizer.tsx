"use client";

import { Copy, Loader2, Sparkles } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";

import { optimizeCrossListingAction } from "@/app/(dashboard)/ai/actions";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toastError, toastSuccess } from "@/components/ui/toaster";
import type { ListingDraftDto } from "@/lib/ai/dto";
import type { ListingMarketplace } from "@/lib/ai/schemas";

import { AiSourceBadges } from "./ai-notes";
import { useOutcomeMessage } from "./use-ai-message";
import type { useAiRequest } from "./use-ai-request";

/** Drafts listing copy for one channel. The reviewer picks what to use; saving and publishing stay in the wizard. */
export function ListingOptimizer({
  productId, marketplace, cost, allowedKeys, request, draft, onDraft, onApply,
}: {
  productId: string;
  marketplace: ListingMarketplace;
  cost: number;
  /** Attribute keys this connection's connector accepts. The draft may target another region's connector. */
  allowedKeys: string[];
  request: ReturnType<typeof useAiRequest>;
  draft: ListingDraftDto | null;
  onDraft: (draft: ListingDraftDto) => void;
  onApply: (picked: { title: string | null; attributes: Record<string, string> }) => void;
}) {
  const t = useTranslations("ai");
  const id = useId();
  const outcomeMessage = useOutcomeMessage();
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [mine, setMine] = useState(false);
  const { pending, run } = request;

  async function generate() {
    setError(null);
    setMine(true);
    const input = { productId, marketplace, note: note.trim() };
    const outcome = await run("listing", input, (requestKey) => optimizeCrossListingAction({ ...input, requestKey }));
    setMine(false);
    if (!outcome) return;
    if (outcome.kind !== "ok") return setError(outcomeMessage(outcome));
    onDraft(outcome.data);
  }

  return (
    <div className="space-y-2 rounded-md border border-dashed p-3" aria-busy={mine && pending}>
      <div className="space-y-1">
        <label htmlFor={`${id}-note`} className="text-xs text-muted-foreground">{t("listing.note")}</label>
        <Input id={`${id}-note`} className="min-h-11" maxLength={300} value={note} disabled={pending} placeholder={t("listing.notePlaceholder")} onChange={(e) => setNote(e.target.value)} />
      </div>
      <Button type="button" variant="outline" className="min-h-11 w-full tabular-nums" disabled={pending} onClick={() => void generate()}>
        {mine && pending ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Sparkles aria-hidden="true" />}
        {mine && pending ? t("listing.generating") : t("listing.generate", { credits: cost })}
      </Button>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {draft ? <DraftReview key={`${draft.title}:${draft.description.length}`} draft={draft} allowedKeys={allowedKeys} onApply={onApply} /> : null}
    </div>
  );
}

function DraftReview({ draft, allowedKeys, onApply }: { draft: ListingDraftDto; allowedKeys: string[]; onApply: Parameters<typeof ListingOptimizer>[0]["onApply"] }) {
  const t = useTranslations("ai");
  const usable = draft.attributes.filter((a) => a.value !== "" && allowedKeys.includes(a.key));
  const [title, setTitle] = useState(true);
  // Values the model could not find in the catalog need a person to tick them.
  const [keys, setKeys] = useState<string[]>(() => usable.filter((a) => !a.needsReview).map((a) => a.key));
  const [applied, setApplied] = useState(false);

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toastSuccess(t("listing.copied"));
    } catch (err) {
      console.error("[ai:listing] clipboard write failed", err);
      toastError(t("listing.copyFailed"));
    }
  }
  const copies = [
    { key: "bullets", text: draft.bullets.join("\n") },
    { key: "description", text: draft.description },
    { key: "searchTerms", text: draft.searchTerms.join(", ") },
  ] as const;

  return (
    <div className="space-y-3 border-t pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium">{t("listing.review")}</p>
        <AiSourceBadges sandbox={draft.sandbox} computed={false} />
      </div>
      <ul className="space-y-1">
        <li>
          <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded-md border px-3 py-2 text-sm">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={title} onChange={(e) => {
              setTitle(e.target.checked);
              setApplied(false);
            }} />
            <span className="min-w-0 break-words"><span className="block text-xs text-muted-foreground">{t("listing.title")}</span>{draft.title}</span>
          </label>
        </li>
        {usable.map((a) => (
          <li key={a.key}>
            <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded-md border px-3 py-2 text-sm">
              <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={keys.includes(a.key)} onChange={(e) => {
                setKeys((k) => (e.target.checked ? [...k, a.key] : k.filter((x) => x !== a.key)));
                setApplied(false);
              }} />
              <span className="min-w-0 flex-1 break-words tabular-nums"><span className="block font-mono text-xs text-muted-foreground">{a.key}</span>{a.value}</span>
              {a.needsReview ? <StatusBadge tone="warning">{t("listing.needsReview")}</StatusBadge> : null}
            </label>
          </li>
        ))}
      </ul>
      {copies.map(({ key, text }) => text ? (
        <div key={key} className="space-y-1 rounded-md border p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">{t(`listing.${key}`)}</p>
            <Button type="button" variant="ghost" size="sm" className="min-h-11" onClick={() => void copy(text)}>
              <Copy aria-hidden="true" />
              {t("listing.copy")}
            </Button>
          </div>
          <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-xs">{text}</p>
        </div>
      ) : null)}
      <p className="text-xs text-muted-foreground">{t("listing.copyHint")}</p>
      {draft.issues.length > 0 ? (
        <div className="rounded-md border border-amber-600/40 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          <p className="font-medium">{t("listing.issues")}</p>
          <ul className="list-disc pl-4">
            {draft.issues.map((i) => (
              <li key={`${i.code}:${i.field}`}>{i.message}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <Button type="button" className="min-h-11 w-full" disabled={!title && keys.length === 0} onClick={() => {
        onApply({ title: title ? draft.title : null, attributes: Object.fromEntries(usable.filter((a) => keys.includes(a.key)).map((a) => [a.key, a.value])) });
        setApplied(true);
      }}>
        {t("listing.apply")}
      </Button>
      <p className="text-xs text-muted-foreground" role={applied ? "status" : undefined}>{t(applied ? "listing.applied" : "listing.applyHint")}</p>
    </div>
  );
}
