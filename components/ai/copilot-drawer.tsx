"use client";

import { ArrowUp, History, Loader2, Plus, Sparkles, Trash2 } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";

import { askCopilotAction, deleteAiConversationAction } from "@/app/(dashboard)/ai/actions";
import { loadConversationAction, loadCopilotAction } from "@/app/(dashboard)/ai/read-actions";
import type { AiAllowlistedView } from "@/adapters/ai/types";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import type { AiStatus, ConversationListItem, CopilotMessageDto } from "@/lib/ai/dto";
import { COPILOT_QUESTION_MAX } from "@/lib/ai/schemas";
import { formatDateTime, formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";

import { CopilotAnswerCard, UserQuestion } from "./copilot-message";
import { useAiMessage, useOutcomeMessage } from "./use-ai-message";
import { useAiRequest } from "./use-ai-request";

/** One question per view. The list comes from the server's view list for this role, so no chip can be refused. */
const STARTERS: readonly { view: AiAllowlistedView; key: "losingSkus" | "returnRates" | "stockOut" | "unsold" | "overdueB2b" | "freight" | "quotes" }[] = [
  { view: "v_sku_profitability", key: "losingSkus" },
  { view: "v_inventory_velocity", key: "stockOut" },
  { view: "v_channel_rto_metrics", key: "returnRates" },
  { view: "v_b2b_receivables_aging", key: "overdueB2b" },
  { view: "v_freight_variances", key: "freight" },
  { view: "v_crm_quote_funnel", key: "quotes" },
  { view: "v_inventory_velocity", key: "unsold" },
];
const MAX_MESSAGES = 200;

type Turn = { id: string; question: string } | CopilotMessageDto;
const isAnswer = (turn: Turn): turn is CopilotMessageDto => "role" in turn;

/**
 * Ask Your Business. Rendered by the shell on every page, so a conversation survives navigation and closing the
 * drawer; the shell keys it by workspace and role, so nothing carries over to another one.
 */
export function CopilotDrawer({ open, onOpenChange, canManageBilling, timeZone }: { open: boolean; onOpenChange: (open: boolean) => void; canManageBilling: boolean; timeZone: string | null }) {
  const t = useTranslations("ai");
  const locale = useLocale();
  const message = useAiMessage();
  const outcomeMessage = useOutcomeMessage();
  const { pending, run } = useAiRequest({ keepKeyOnConflict: true });

  const [status, setStatus] = useState<AiStatus | null>(null);
  const [conversations, setConversations] = useState<ConversationListItem[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ question: string; text: string; creditsOut: boolean } | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const latest = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(async () => {
    try {
      const res = await loadCopilotAction();
      if (!res.ok) return setLoadError(message(res));
      setStatus(res.data.status);
      setConversations(res.data.conversations);
      setLoadError(null);
    } catch (err) {
      console.error("[ai:copilot] could not load the drawer", err);
      setLoadError(t("problem.loadFailed"));
    }
  }, [message, t]);

  // Every opening refreshes credits and history: other screens spend from the same balance.
  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  useEffect(() => {
    latest.current?.scrollIntoView({ block: "start" });
  }, [open, turns, asking, failed]);

  const busy = pending || opening !== null || deleting !== null;
  const full = turns.length >= MAX_MESSAGES;
  const credits = status?.credits ?? null;
  const blocked = !status || !status.enabled || Boolean(status.creditsIssue) || full;

  async function ask(text: string) {
    const question = text.trim();
    if (question.length < 3 || busy || blocked) return;
    setFailed(null);
    setAsking(question);
    setShowHistory(false);
    setDraft("");
    const outcome = await run("copilot", { question, conversationId }, (requestKey) => askCopilotAction({ question, conversationId, requestKey }));
    setAsking(null);
    if (!outcome) return;
    if (outcome.kind !== "ok") {
      const conflict = outcome.kind === "failed" && outcome.failure.error === "idempotency_conflict";
      setFailed({
        question,
        text: conflict ? t("problem.stillRunning") : outcome.kind === "lost" ? t("problem.lostQuestion") : outcomeMessage(outcome) ?? "",
        creditsOut: outcome.kind === "failed" && outcome.failure.error === "ai_credits_exhausted",
      });
      return;
    }
    const answer = outcome.data;
    setConversationId(answer.conversationId);
    setTurns((list) => [...list, { id: `q-${answer.message.id}`, question }, answer.message]);
    setConversations((list) => {
      const known = list.find((c) => c.id === answer.conversationId);
      const item: ConversationListItem = {
        id: answer.conversationId, title: known?.title ?? question.slice(0, 120), messageCount: (known?.messageCount ?? 0) + 2, lastMessageAt: answer.message.createdAt,
      };
      return [item, ...list.filter((c) => c.id !== item.id)];
    });
    if (answer.creditsRemaining === null) {
      // Null means unlimited, or a replayed answer that does not know the balance.
      if (!credits?.unlimited) void load();
    } else {
      const remaining = answer.creditsRemaining;
      setStatus((s) => (s?.credits ? { ...s, credits: { ...s.credits, remaining } } : s));
    }
  }

  function startNew() {
    setConversationId(null);
    setTurns([]);
    setFailed(null);
    setShowHistory(false);
    input.current?.focus();
  }

  async function openConversation(id: string) {
    if (busy) return;
    setOpening(id);
    setFailed(null);
    try {
      const res = await loadConversationAction({ conversationId: id });
      if (!res.ok) {
        setLoadError(message(res));
        return;
      }
      setLoadError(null);
      setConversationId(res.data.id);
      setTurns(res.data.messages.map((m): Turn => (m.role === "user" ? { id: m.id, question: m.content } : m)));
      setShowHistory(false);
    } catch (err) {
      console.error("[ai:copilot] could not open a conversation", err);
      setLoadError(t("problem.loadFailed"));
    } finally {
      setOpening(null);
    }
  }

  async function remove(id: string) {
    if (confirmDelete !== id) {
      setConfirmDelete(id);
      return;
    }
    if (busy) return;
    setDeleting(id);
    try {
      const res = await deleteAiConversationAction({ conversationId: id });
      // Already gone (another tab) is the result the user asked for.
      if (!res.ok && res.error !== "not_found") {
        setLoadError(message(res));
        return;
      }
      setLoadError(null);
      setConversations((list) => list.filter((c) => c.id !== id));
      if (conversationId === id) {
        setConversationId(null);
        setTurns([]);
      }
    } catch (err) {
      console.error("[ai:copilot] could not delete a conversation", err);
      setLoadError(t("problem.loadFailed"));
    } finally {
      setDeleting(null);
      setConfirmDelete(null);
    }
  }

  const starters = STARTERS.filter((s) => status?.views.includes(s.view));
  const cost = status?.costs.copilot ?? 1;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl">
        <SheetHeader className="space-y-1 border-b px-4 py-4 pr-14 text-left">
          <div className="flex flex-wrap items-center gap-2">
            <SheetTitle className="flex items-center gap-2 text-base">
              <Sparkles className="size-4 text-muted-foreground" aria-hidden="true" />
              {t("copilot.title")}
            </SheetTitle>
            {credits ? (
              <span className="rounded-md border px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground" role="status">
                {credits.unlimited || credits.remaining === null ? t("copilot.creditsUnlimited") : t("copilot.creditsLeft", { count: credits.remaining, formatted: formatNumber(credits.remaining, locale) })}
              </span>
            ) : null}
            {status?.sandboxMode ? <span className="rounded-md border border-sky-500/40 px-2 py-0.5 text-xs font-medium text-sky-700 dark:text-sky-300">{t("badge.sandbox")}</span> : null}
          </div>
          <SheetDescription className="text-xs">{t("copilot.subtitle")}</SheetDescription>
          <div className="flex gap-2 pt-1">
            <Button type="button" variant="outline" size="sm" className="min-h-11" disabled={busy} onClick={startNew}>
              <Plus aria-hidden="true" />
              {t("copilot.newChat")}
            </Button>
            <Button type="button" variant="outline" size="sm" className="min-h-11" disabled={pending} aria-expanded={showHistory} aria-controls="copilot-history" onClick={() => {
              setShowHistory((v) => !v);
              setConfirmDelete(null);
            }}>
              <History aria-hidden="true" />
              {t("copilot.history")}
            </Button>
          </div>
        </SheetHeader>

        {showHistory ? (
          <section id="copilot-history" aria-label={t("copilot.history")} className="max-h-[45vh] shrink-0 overflow-y-auto border-b bg-muted/30 p-2">
            {conversations.length === 0 ? <p className="p-3 text-sm text-muted-foreground">{t("copilot.historyEmpty")}</p> : null}
            <fieldset disabled={busy} className="min-w-0">
              <ul className="space-y-0.5">
                {conversations.map((c) => (
                  <li key={c.id} className={cn("flex items-center gap-1 rounded-md", c.id === conversationId && "bg-accent")}>
                    <button
                      type="button"
                      onClick={() => void openConversation(c.id)}
                      aria-current={c.id === conversationId ? "true" : undefined}
                      className="min-h-11 min-w-0 flex-1 cursor-pointer rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <span className="block truncate text-sm">{c.title || t("copilot.untitled")}</span>
                      <span className="block text-xs tabular-nums text-muted-foreground">
                        {formatDateTime(c.lastMessageAt, locale, timeZone ?? undefined)} · {t("copilot.questionCount", { count: Math.ceil(c.messageCount / 2) })}
                      </span>
                    </button>
                    {opening === c.id ? <Loader2 className="size-4 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden="true" /> : null}
                    <Button
                      type="button"
                      variant={confirmDelete === c.id ? "destructive" : "ghost"}
                      size="sm"
                      className="min-h-11 min-w-11"
                      aria-label={confirmDelete === c.id ? t("copilot.deleteConfirmLabel", { title: c.title }) : t("copilot.deleteLabel", { title: c.title })}
                      onClick={() => void remove(c.id)}
                      onBlur={() => setConfirmDelete((id) => (id === c.id && deleting !== c.id ? null : id))}
                    >
                      {confirmDelete === c.id ? t("copilot.deleteConfirm") : <Trash2 aria-hidden="true" />}
                    </Button>
                  </li>
                ))}
              </ul>
            </fieldset>
          </section>
        ) : null}

        <div role="log" aria-label={t("copilot.title")} className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {loadError ? (
            <Alert variant="destructive" className="flex flex-wrap items-center justify-between gap-2">
              <span>{loadError}</span>
              <Button type="button" variant="outline" size="sm" className="min-h-11 text-foreground" onClick={() => void load()}>
                {t("retry")}
              </Button>
            </Alert>
          ) : null}
          {status && !status.enabled ? <Alert>{t("problem.featureOff")}</Alert> : null}
          {status?.creditsIssue ? <Alert>{message(status.creditsIssue)}</Alert> : null}
          {!status && !loadError ? (
            <div className="space-y-3" role="status" aria-busy="true">
              <span className="sr-only">{t("loading")}</span>
              <Skeleton className="h-5 w-48" />
              <Skeleton className="h-11 w-full" />
              <Skeleton className="h-11 w-full" />
              <Skeleton className="h-11 w-3/4" />
            </div>
          ) : null}

          {status && turns.length === 0 && !asking && !failed ? (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">{t("copilot.emptyHint")}</p>
              <ul className="flex flex-col gap-2">
                {starters.map((s) => (
                  <li key={s.key}>
                    <button
                      type="button"
                      disabled={busy || blocked}
                      onClick={() => void ask(t(`starters.${s.key}`))}
                      className="min-h-11 w-full cursor-pointer rounded-md border px-3 py-2 text-left text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {t(`starters.${s.key}`)}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {turns.map((turn, i) => (
            <div key={turn.id} ref={!asking && !failed && i === turns.length - 2 ? latest : undefined} className="scroll-mt-4">
              {isAnswer(turn) ? <CopilotAnswerCard message={turn} /> : <UserQuestion>{turn.question}</UserQuestion>}
            </div>
          ))}

          {asking ? (
            <div ref={latest} className="scroll-mt-4 space-y-4">
              <UserQuestion>{asking}</UserQuestion>
              <div className="space-y-3 rounded-lg border p-4" role="status" aria-busy="true">
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  {t("copilot.thinking")}
                </p>
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-4/5" />
                <Skeleton className="h-32 w-full" />
              </div>
            </div>
          ) : null}

          {failed ? (
            <div ref={latest} className="scroll-mt-4 space-y-3">
              <UserQuestion>{failed.question}</UserQuestion>
              <Alert variant="destructive" className="space-y-2">
                <p>{failed.text}</p>
                <div className="flex flex-wrap gap-2">
                  {failed.creditsOut ? (
                    canManageBilling ? (
                      <Button asChild variant="outline" size="sm" className="min-h-11 text-foreground">
                        <Link href="/settings/billing" onClick={() => onOpenChange(false)}>{t("copilot.openBilling")}</Link>
                      </Button>
                    ) : null
                  ) : (
                    <Button type="button" variant="outline" size="sm" className="min-h-11 text-foreground" disabled={busy} onClick={() => void ask(failed.question)}>
                      {t("retry")}
                    </Button>
                  )}
                  <Button type="button" variant="outline" size="sm" className="min-h-11 text-foreground" disabled={busy} onClick={() => {
                    setDraft(failed.question);
                    setFailed(null);
                    input.current?.focus();
                  }}>
                    {t("copilot.editQuestion")}
                  </Button>
                </div>
              </Alert>
            </div>
          ) : null}
          {full ? <Alert>{t("problem.conversationFull")}</Alert> : null}
        </div>

        <form
          className="space-y-2 border-t p-4"
          onSubmit={(e) => {
            e.preventDefault();
            void ask(draft);
          }}
        >
          <label htmlFor="copilot-question" className="sr-only">
            {t("copilot.inputLabel")}
          </label>
          <div className="flex items-end gap-2">
            <Textarea
              id="copilot-question"
              ref={input}
              rows={2}
              maxLength={COPILOT_QUESTION_MAX}
              value={draft}
              disabled={blocked}
              placeholder={t("copilot.placeholder")}
              className="max-h-40 min-h-11 resize-none"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
                e.preventDefault();
                void ask(draft);
              }}
            />
            <Button type="submit" size="icon" className="size-11 shrink-0" disabled={busy || blocked || draft.trim().length < 3} aria-label={t("copilot.send")}>
              {pending ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <ArrowUp aria-hidden="true" />}
            </Button>
          </div>
          <p className="text-xs tabular-nums text-muted-foreground">{t("copilot.footnote", { credits: cost })}</p>
        </form>
      </SheetContent>
    </Sheet>
  );
}
