"use client";

import { Menu, Sparkles } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";

import { Toaster } from "@/components/ui/toaster";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import type { SyncHealthDTO } from "@/lib/marketplace/dto";
import type { ChannelStatus } from "@/lib/tenant/queries";
import { cn } from "@/lib/utils";

import { AlertToastHost } from "@/components/notifications/alert-toast-host";
import { NotificationStreamProvider } from "@/components/notifications/notification-stream-provider";
import type { NotificationDTO } from "@/lib/notifications/dto";

import { CommandPalette } from "./command-palette";
import { flattenNavItems, type NavSection } from "./nav-config";
import { IdleSignOut } from "./idle-sign-out";
import { NotificationCenter } from "./notification-center";
import { RefreshButton } from "./refresh-button";
import { SidebarNav } from "./sidebar-nav";
import { SyncStatusPill } from "./sync-status-pill";
import { UserMenu } from "./user-menu";
import { WorkspaceRequestGuard } from "./workspace-request-guard";
import { WorkspaceSwitcher, type WorkspaceOption } from "./workspace-switcher";
import { ImpersonationBanner } from "./impersonation-banner";
import { SupportSessionSync } from "./support-session-sync";
import type { ImpersonationState } from "@/lib/auth/server";

const HOVER_MS = 150;

/** Loaded on first use: most page views never open the Copilot. */
const CopilotDrawer = dynamic(() => import("@/components/ai/copilot-drawer").then((m) => m.CopilotDrawer), { ssr: false });

export type ShellProps = {
  children: React.ReactNode;
  accentVars: Record<string, string>;
  navSections: NavSection[];
  workspace: WorkspaceOption;
  workspaces: WorkspaceOption[];
  logoUrl: string | null;
  sandbox: boolean;
  user: { email: string; fullName: string | null; roleLabel: string };
  channels: ChannelStatus[];
  syncHealth: SyncHealthDTO | null;
  notificationItems: NotificationDTO[];
  unreadCount: number;
  latestSeq: number;
  alertChimeEnabled: boolean;
  alertToastEnabled: boolean;
  nowMs: number;
  impersonation: ImpersonationState | null;
  impersonationEnded: boolean;
  workspaceSuspended: boolean;
  isPlatformAdmin: boolean;
  copilotEnabled: boolean;
  timeZone: string | null;
};

function canHoverOpen(): boolean {
  return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
}

export function AppShell(props: ShellProps) {
  const t = useTranslations("nav");
  const tShell = useTranslations("shell");
  const tCommon = useTranslations("common");
  const pathname = usePathname();
  const navItems = flattenNavItems(props.navSections);
  const [expanded, setExpanded] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [copilotOpen, setCopilotOpen] = useState(false);
  const [copilotUsed, setCopilotUsed] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const hoverTimer = useRef<number | null>(null);
  const switcherOpenRef = useRef(false);
  const openReason = useRef<"hover" | "focus" | "tap" | null>(null);

  function openCopilot() {
    setCopilotUsed(true);
    setCopilotOpen(true);
  }

  const clearHoverTimer = useCallback(() => {
    if (hoverTimer.current !== null) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
  }, []);

  const scheduleExpanded = useCallback(
    (next: boolean) => {
      clearHoverTimer();
      hoverTimer.current = window.setTimeout(() => {
        hoverTimer.current = null;
        if (!next && switcherOpenRef.current) return;
        if (!next && openReason.current === "focus" && sidebarRef.current?.contains(document.activeElement)) return;
        if (!next) openReason.current = null;
        setExpanded(next);
      }, HOVER_MS);
    },
    [clearHoverTimer]
  );

  const closeSidebar = useCallback(() => {
    clearHoverTimer();
    openReason.current = null;
    setExpanded(false);
  }, [clearHoverTimer]);

  useEffect(() => () => clearHoverTimer(), [clearHoverTimer]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape" || !expanded) return;
      if (switcherOpenRef.current) return;
      if (document.querySelector('[role="dialog"][data-state="open"]')) return;
      const focusInSidebar = Boolean(sidebarRef.current?.contains(document.activeElement));
      if (!focusInSidebar && openReason.current !== "focus") return;
      e.preventDefault();
      closeSidebar();
      if (focusInSidebar && document.activeElement instanceof HTMLElement) document.activeElement.blur();
    }
    function onPointerDown(e: PointerEvent) {
      if (!expanded) return;
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (sidebarRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-workspace-switcher]")) return;
      if (switcherOpenRef.current) return;
      closeSidebar();
    }
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [closeSidebar, expanded]);

  function requestExpand() {
    clearHoverTimer();
    openReason.current = "tap";
    setExpanded(true);
  }

  return (
    <NotificationStreamProvider
      key={props.workspace.tenantId}
      initialItems={props.notificationItems}
      initialUnread={props.unreadCount}
      initialLatestSeq={props.latestSeq}
      chimeEnabled={props.alertChimeEnabled}
    >
    <WorkspaceRequestGuard tenantId={props.workspace.tenantId} />
    <div className="tenant-theme flex min-h-screen bg-background" style={props.accentVars as React.CSSProperties}>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:ring-1 focus:ring-ring"
      >
        {tCommon("skipToContent")}
      </a>

      <div className="hidden w-16 shrink-0 md:block" aria-hidden="true" />

      <aside
        ref={sidebarRef}
        data-sidebar
        data-expanded={expanded ? "true" : "false"}
        className={cn(
          "fixed inset-y-0 left-0 z-40 hidden flex-col border-r bg-sidebar md:flex",
          expanded ? "w-60 shadow-md" : "w-16"
        )}
        onMouseEnter={() => {
          if (!canHoverOpen()) return;
          if (openReason.current !== "focus") openReason.current = "hover";
          scheduleExpanded(true);
        }}
        onMouseLeave={() => {
          if (canHoverOpen()) scheduleExpanded(false);
        }}
        onClickCapture={() => {
          if (!expanded) requestExpand();
        }}
        onFocusCapture={() => {
          clearHoverTimer();
          if (openReason.current !== "hover") openReason.current = "focus";
          setExpanded(true);
        }}
        onBlurCapture={(e) => {
          const next = e.relatedTarget;
          if (next instanceof Node && sidebarRef.current?.contains(next)) return;
          if (switcherOpenRef.current) return;
          scheduleExpanded(false);
        }}
      >
        <div className="border-b p-2" data-workspace-switcher>
          <WorkspaceSwitcher
            current={props.workspace}
            logoUrl={props.logoUrl}
            options={props.workspaces}
            collapsed={!expanded}
            onOpenChange={(open) => {
              switcherOpenRef.current = open;
            }}
          />
        </div>
        <Suspense fallback={<div className="flex-1" />}>
          <SidebarNav
            key={pathname}
            sections={props.navSections}
            expanded={expanded}
            compact
            onRequestExpand={requestExpand}
          />
        </Suspense>
      </aside>

      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="left" className="flex w-72 flex-col gap-0 p-0">
          <SheetTitle className="sr-only">{t("main")}</SheetTitle>
          <SheetDescription className="sr-only">{t("main")}</SheetDescription>
          <div className="border-b p-2 pr-14">
            <WorkspaceSwitcher current={props.workspace} logoUrl={props.logoUrl} options={props.workspaces} collapsed={false} />
          </div>
          <Suspense fallback={<div className="flex-1" />}>
            <SidebarNav key={pathname} sections={props.navSections} expanded compact={false} onNavigate={() => setMobileOpen(false)} />
          </Suspense>
        </SheetContent>
      </Sheet>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* One sticky block: the support banner stacks above the top bar instead of covering it. */}
        <div className="sticky top-0 z-30">
        {props.impersonation ? <ImpersonationBanner impersonation={props.impersonation} /> : null}
        {props.impersonationEnded ? (
          <div className="border-b bg-muted px-3 py-2 text-sm" role="status">
            <p className="text-muted-foreground">{tShell("impersonationEndedNotice")}</p>
            <a href="/api/admin/impersonation/ended" className="font-medium text-primary underline underline-offset-2">
              {tShell("impersonationEndedCta")}
            </a>
          </div>
        ) : null}
        {props.workspaceSuspended ? (
          <div className="border-b border-destructive/40 bg-destructive/10 px-3 py-2 text-sm" role="alert">
            {tShell("workspaceSuspendedInline")}
          </div>
        ) : null}
        <header className="flex h-14 items-center gap-1 border-b bg-background/95 px-3 backdrop-blur supports-[backdrop-filter]:bg-background/80 sm:gap-2 sm:px-4">
          <button
            type="button"
            onClick={() => setMobileOpen(true)}
            className="inline-flex size-11 cursor-pointer items-center justify-center rounded-md hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:hidden"
            aria-label={t("openMenu")}
          >
            <Menu className="size-4" aria-hidden="true" />
          </button>
          <div className="min-w-11 flex-1">
            <CommandPalette navItems={navItems} workspaces={props.workspaces} currentTenantId={props.workspace.tenantId} onAskCopilot={props.copilotEnabled ? openCopilot : null} />
          </div>
          {props.sandbox ? (
            <span className="hidden rounded-md border border-sky-500/40 px-2 py-0.5 text-xs font-medium text-sky-700 dark:text-sky-300 sm:inline">
              {tShell("sandboxBadge")}
            </span>
          ) : null}
          {props.copilotEnabled ? (
            <button
              type="button"
              onClick={openCopilot}
              aria-haspopup="dialog"
              aria-expanded={copilotOpen}
              aria-label={tShell("copilot")}
              className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-md border px-0 text-sm font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:px-3"
            >
              <Sparkles className="size-4" aria-hidden="true" />
              <span className="hidden md:inline">{tShell("copilot")}</span>
            </button>
          ) : null}
          <RefreshButton />
          <SyncStatusPill initial={props.channels} initialHealth={props.syncHealth} nowMs={props.nowMs} />
          <NotificationCenter nowMs={props.nowMs} />
          <UserMenu
            email={props.user.email}
            fullName={props.user.fullName}
            roleLabel={props.user.roleLabel}
            showPlatformAdmin={props.isPlatformAdmin && !props.impersonation}
          />
        </header>
        </div>
        <main id="main" className="min-w-0 flex-1 px-4 py-6 pb-[calc(6rem+env(safe-area-inset-bottom,0px))] sm:px-6 lg:px-8">
          {props.children}
        </main>
        <Link
          href="/help"
          data-help-fab
          title={tShell("help")}
          aria-label={tShell("help")}
          className="fixed bottom-[calc(1rem+env(safe-area-inset-bottom,0px))] right-4 z-40 inline-flex size-11 items-center justify-center rounded-full border bg-background text-lg font-semibold text-foreground shadow-md hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span aria-hidden="true">?</span>
        </Link>
        <Toaster />
        {props.copilotEnabled && copilotUsed ? (
          <CopilotDrawer
            key={`${props.workspace.tenantId}:${props.workspace.role}`}
            open={copilotOpen}
            onOpenChange={setCopilotOpen}
            canManageBilling={navItems.some((item) => item.key === "billing")}
            timeZone={props.timeZone}
          />
        ) : null}
        {props.isPlatformAdmin ? <SupportSessionSync /> : null}
        <IdleSignOut />
        <AlertToastHost nowMs={props.nowMs} toastEnabled={props.alertToastEnabled} />
      </div>
    </div>
    </NotificationStreamProvider>
  );
}
