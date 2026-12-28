"use client";

import { ChevronDown, Loader2, Search, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";

import { FavoritesColumn } from "@/components/search/favorites-column";
import { FilterColumn } from "@/components/search/filter-column";
import { GroupColumn } from "@/components/search/group-column";
import { focusFirstStop, moveInPanel } from "@/components/search/panel-parts";
import { SaveSearchDialog } from "@/components/search/save-search-dialog";
import type { ListSearch } from "@/components/search/use-list-search";
import { useSearchLabels, type SearchOptions } from "@/components/search/use-search-labels";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { removeChip, searchChips, type SearchState } from "@/lib/search/state";
import { clearSearch } from "@/lib/search/ui";
import { cn } from "@/lib/utils";

const TYPING_PAUSE_MS = 300;
const PHONE = "(max-width: 639px)";
const NO_OPTIONS: SearchOptions = {};
const NO_KEYS: readonly string[] = [];
const TABS = ["filters", "groupBy", "favorites"] as const;
type Tab = (typeof TABS)[number];

function usePhone(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(PHONE);
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => window.matchMedia(PHONE).matches,
    () => false
  );
}

type Props = {
  search: ListSearch;
  /** Names of the values only the page knows: locations, stores, people, categories. */
  options?: SearchOptions;
  /** What the box searches: "Search order number or customer". */
  label: string;
  /** Shown in the empty box; the label when absent. */
  placeholder?: string;
  /** Filters this page does not offer. */
  hidden?: readonly string[];
  /** Filters without a list of values that may be typed in. */
  typed?: readonly string[];
};

/**
 * The search of a list: one line with the text, the active filters as chips, and a panel over the list with filters, grouping and
 * favourites. Every choice applies at once. Typing or scanning never opens the panel.
 */
export function SearchPanel({ search, options = NO_OPTIONS, label, placeholder = label, hidden = NO_KEYS, typed = NO_KEYS }: Props) {
  const t = useTranslations("search");
  const phone = usePhone();
  const { state, apply, pending } = search;
  const labels = useSearchLabels(search.listKey, search.view, options);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<Tab>("filters");
  /** What is being typed; null = the box shows the search that is on. */
  const [draft, setDraft] = useState<string | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const chevron = useRef<HTMLButtonElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  /** The panel takes the focus unless the box was clicked: then the user can go on typing. */
  const enterPanel = useRef(false);
  /** One step of the Back button for one go at typing. */
  const stepMade = useRef(false);

  const text = draft ?? state.q ?? "";
  const waiting = draft !== null && (draft.trim() || null) !== state.q;

  const send = useCallback(
    (value: string) => {
      apply({ ...state, q: value.trim() || null }, { replace: stepMade.current });
      stepMade.current = true;
    },
    [apply, state]
  );
  useEffect(() => {
    if (!waiting || draft === null) return;
    const timer = setTimeout(() => send(draft), TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [waiting, draft, send]);
  useEffect(() => {
    // Back and Forward show their own search text, also while the box has the focus.
    const reset = () => setDraft(null);
    window.addEventListener("popstate", reset);
    return () => window.removeEventListener("popstate", reset);
  }, []);

  const chips = searchChips(state).filter((chip) => chip.kind !== "q");
  const active = chips.length > 0 || state.q !== null || text !== "";

  // A new chip is added at the end: it must be seen, also when the strip is full.
  const count = chips.length;
  const counted = useRef(count);
  useEffect(() => {
    if (count > counted.current && strip.current) strip.current.scrollLeft = strip.current.scrollWidth;
    counted.current = count;
  }, [count]);

  function show(from: HTMLElement | null, focusPanel: boolean) {
    opener.current = from;
    enterPanel.current = focusPanel;
    setOpen(true);
  }
  /** Back to where the panel was opened from, unless the user already went somewhere else. */
  function returnFocus(event: Event) {
    event.preventDefault();
    const at = document.activeElement;
    if (!at || at === document.body) (opener.current?.isConnected ? opener.current : input.current)?.focus();
  }
  function remove(index: number) {
    const chip = chips[index];
    if (!chip) return;
    apply(removeChip(state, chip.id));
    requestAnimationFrame(() => {
      const left = strip.current?.querySelectorAll<HTMLElement>("button") ?? [];
      (left[Math.min(index, left.length - 1)] ?? input.current)?.focus();
    });
  }

  function onInputKey(event: KeyboardEvent<HTMLInputElement>) {
    const box = event.currentTarget;
    if (event.key === "Enter") {
      event.preventDefault();
      setOpen(false);
      if (waiting) send(text);
      // The next scan replaces this one.
      box.select();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      if (open) focusFirstStop(panel.current);
      else show(box, true);
    } else if ((event.key === "Backspace" || event.key === "ArrowLeft") && box.selectionStart === 0 && box.selectionEnd === 0 && chips.length) {
      event.preventDefault();
      [...(strip.current?.querySelectorAll<HTMLElement>("button") ?? [])].at(-1)?.focus();
    }
  }
  function onChipKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const all = [...(strip.current?.querySelectorAll<HTMLElement>("button") ?? [])];
    if (event.key === "Backspace" || event.key === "Delete") remove(index);
    else if (event.key === "ArrowLeft") all[index - 1]?.focus();
    else if (event.key === "ArrowRight") (all[index + 1] ?? input.current)?.focus();
    else if (event.key === "ArrowDown") show(event.currentTarget, true);
    else return;
    event.preventDefault();
  }

  const change = (next: SearchState) => apply(next);
  const columns: Record<Tab, React.ReactNode> = {
    filters: <FilterColumn search={search} labels={labels} options={options} hidden={hidden} typed={typed} state={state} onChange={change} />,
    groupBy: <GroupColumn search={search} labels={labels} state={state} onChange={change} />,
    favorites: (
      <FavoritesColumn
        search={search} state={state}
        onOpen={(next) => { apply(next); setOpen(false); }}
        onSave={() => { setOpen(false); setSaving(true); }}
      />
    ),
  };
  const moveKeys = (event: KeyboardEvent<HTMLDivElement>) => moveInPanel(event, () => !phone && input.current?.focus());
  const enter = (event: Event) => {
    event.preventDefault();
    if (enterPanel.current) focusFirstStop(panel.current);
  };

  return (
    <div role="search" aria-label={t("label")}>
      <Popover open={open && !phone} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div ref={bar} className="flex h-control min-h-control w-full min-w-0 items-center rounded-md border bg-background shadow-sm focus-within:ring-1 focus-within:ring-ring">
            <span className="flex w-10 shrink-0 items-center justify-center text-muted-foreground" aria-hidden="true">
              {pending ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" /> : <Search className="size-4" />}
            </span>
            {chips.length ? (
              <div ref={strip} role="group" aria-label={t("chips")} className="flex max-w-[45%] shrink items-center gap-1 overflow-x-auto pr-3 [mask-image:linear-gradient(to_right,black_calc(100%-0.75rem),transparent)] [scrollbar-width:none] sm:max-w-[65%]">
                {chips.map((chip, i) => {
                  const name = labels.chip(chip);
                  return (
                    <button key={chip.id} type="button" aria-label={t("remove", { label: name })} title={name} className="group flex h-11 shrink-0 cursor-pointer items-center focus-visible:outline-none" onClick={() => remove(i)} onKeyDown={(e) => onChipKey(e, i)}>
                      <span className={cn("flex h-7 max-w-64 items-center gap-1 rounded border px-2 text-xs group-hover:border-foreground/40 group-focus-visible:ring-1 group-focus-visible:ring-ring", chip.kind === "group" ? "bg-background" : "bg-muted")}>
                        <span className="truncate tabular-nums">{name}</span>
                        <X aria-hidden="true" className="size-3 shrink-0" />
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
            <input
              ref={input}
              type="text"
              inputMode="search"
              enterKeyHint="search"
              autoComplete="off"
              spellCheck={false}
              maxLength={200}
              aria-label={label}
              placeholder={placeholder}
              className="h-full min-w-20 flex-1 bg-transparent px-2 text-field text-foreground outline-none placeholder:text-muted-foreground"
              value={text}
              onClick={(e) => !phone && !open && show(e.currentTarget, false)}
              onChange={(e) => {
                setDraft(e.target.value);
                setOpen(false);
              }}
              onKeyDown={onInputKey}
              onBlur={() => {
                if (waiting) send(text);
                setDraft(null);
                stepMade.current = false;
              }}
            />
            {active ? (
              <button
                type="button"
                className="flex h-full min-w-11 shrink-0 cursor-pointer items-center justify-center px-2 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => {
                  setDraft(null);
                  apply(clearSearch(state));
                  input.current?.focus();
                }}
              >
                <X aria-hidden="true" className="size-4 sm:hidden" />
                <span className="max-sm:sr-only">{t("clearAll")}</span>
              </button>
            ) : null}
            <button
              ref={chevron}
              type="button"
              aria-label={t("open")}
              aria-haspopup="dialog"
              aria-expanded={open}
              className="flex h-full w-11 shrink-0 cursor-pointer items-center justify-center rounded-r-md border-l text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={(e) => (open ? setOpen(false) : show(e.currentTarget, true))}
            >
              <ChevronDown aria-hidden="true" className={cn("size-4 transition-transform", open && "rotate-180")} />
            </button>
          </div>
        </PopoverAnchor>
        <PopoverContent
          ref={panel}
          align="start"
          aria-label={t("panel")}
          className="grid max-h-[min(75vh,calc(100vh-12rem),var(--radix-popover-content-available-height))] w-[min(60rem,var(--radix-popover-trigger-width))] max-w-none grid-cols-3 grid-rows-[minmax(0,1fr)] divide-x overflow-hidden"
          onOpenAutoFocus={enter}
          onCloseAutoFocus={returnFocus}
          onInteractOutside={(e) => bar.current?.contains(e.target as Node) && e.preventDefault()}
          onKeyDown={moveKeys}
        >
          {TABS.map((name) => <div key={name} className="min-h-0 overflow-y-auto overscroll-contain">{columns[name]}</div>)}
        </PopoverContent>
      </Popover>

      <Sheet open={open && phone} onOpenChange={setOpen}>
        <SheetContent side="bottom" className="flex h-dvh flex-col gap-0 p-0" onOpenAutoFocus={enter} onCloseAutoFocus={returnFocus}>
          <SheetTitle className="flex h-16 shrink-0 items-center px-4">{t("panel")}</SheetTitle>
          <SheetDescription className="sr-only">{t("open")}</SheetDescription>
          <div role="tablist" aria-label={t("panel")} className="grid shrink-0 grid-cols-3 border-b">
            {TABS.map((name) => (
              <button
                key={name} type="button" role="tab" id={`search-tab-${name}`} aria-selected={tab === name} aria-controls="search-tab-panel" tabIndex={tab === name ? 0 : -1}
                className={cn("min-h-11 cursor-pointer border-b-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring", tab === name ? "border-primary font-medium" : "border-transparent text-muted-foreground")}
                onClick={() => setTab(name)}
                onKeyDown={(e) => {
                  const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
                  if (!step) return;
                  e.preventDefault();
                  const next = TABS[(TABS.indexOf(name) + step + TABS.length) % TABS.length]!;
                  setTab(next);
                  document.getElementById(`search-tab-${next}`)?.focus();
                }}
              >
                {t(name)}
              </button>
            ))}
          </div>
          <div ref={panel} role="tabpanel" id="search-tab-panel" aria-labelledby={`search-tab-${tab}`} className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-8" onKeyDown={moveKeys}>
            {columns[tab]}
          </div>
          <div className="shrink-0 border-t p-3">
            <Button type="button" className="min-h-11 w-full cursor-pointer" onClick={() => setOpen(false)}>{t("showResults")}</Button>
          </div>
        </SheetContent>
      </Sheet>

      {saving ? <SaveSearchDialog search={search} state={state} labels={searchChips(state).map(labels.chip)} onClose={() => setSaving(false)} onCloseAutoFocus={returnFocus} /> : null}
    </div>
  );
}
