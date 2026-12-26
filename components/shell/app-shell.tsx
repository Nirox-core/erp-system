"use client";

import {
  BellRing,
  Boxes,
  Building2,
  CreditCard,
  ContactRound,
  FileSpreadsheet,
  FileText,
  Kanban,
  LayoutDashboard,
  Menu,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  ScanBarcode,
  ScrollText,
  ShieldAlert,
  Settings,
  ShoppingCart,
  Tags,
  Truck,
  Users,
  Unplug,
  CircleHelp,
  ClipboardCheck,
  ClipboardList,
  ListChecks,
  PackageCheck,
  ShoppingBasket,
  Undo2,
  ReceiptText,
  Scale,
  Sparkles,
} from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { Toaster } from "@/components/ui/toaster";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import type { SyncHealthDTO } from "@/lib/marketplace/dto";
import type { ChannelStatus } from "@/lib/tenant/queries";
import { cn } from "@/lib/utils";

import { AlertToastHost } from "@/components/notifications/alert-toast-host";
import { NotificationStreamProvider } from "@/components/notifications/notification-stream-provider";
import type { NotificationDTO } from "@/lib/notifications/dto";

import { CommandPalette } from "./command-palette";
import type { NavItem, NavKey } from "./nav-config";
import { IdleSignOut } from "./idle-sign-out";
import { NotificationCenter } from "./notification-center";
import { RefreshButton } from "./refresh-button";
import { SyncStatusPill } from "./sync-status-pill";
import { UserMenu } from "./user-menu";
import { WorkspaceRequestGuard } from "./workspace-request-guard";
import { WorkspaceSwitcher, type WorkspaceOption } from "./workspace-switcher";
import { ImpersonationBanner } from "./impersonation-banner";
import { SupportSessionSync } from "./support-session-sync";
import type { ImpersonationState } from "@/lib/auth/server";

const ICONS: Record<NavKey, typeof LayoutDashboard> = {
  dashboard: LayoutDashboard,
  catalog: Package,
  inventory: Boxes,
  orders: ShoppingCart,
  pos: ScanBarcode,
  b2b: Building2,
  crm: ContactRound,
  deals: Kanban,
  priceLists: Tags,
  quotations: FileSpreadsheet,
  invoices: FileText,
  integrations: Unplug,
  logistics: Truck,
  pickLists: ListChecks,
  packing: PackageCheck,
  workspace: Settings,
  team: Users,
  billing: CreditCard,
  auditLog: ScrollText,
  securityEvents: ShieldAlert,
  alerts: BellRing,
  procurement: ClipboardList,
  reconciliation: Scale,
  ai: Sparkles,
  stockCounts: ClipboardCheck,
  buyingList: ShoppingBasket,
  returns: Undo2,
  debitNotes: ReceiptText,
};

/** Loaded on first use: most page views never open the Copilot. */
const CopilotDrawer = dynamic(() => import("@/components/ai/copilot-drawer").then((m) => m.CopilotDrawer), { ssr: false });

export const SIDEBAR_COOKIE = "oms_sidebar";

export type ShellProps = {
  children: React.ReactNode;
  accentVars: Record<string, string>;
  navItems: NavItem[];
  initialCollapsed: boolean;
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

function isActive(pathname: string, href: string): boolean {
  if (href === "/settings" || href === "/crm") return pathname === href;
  return pathname === href || pathname.startsWith(`${href}/`);
}

function NavList({
  items,
  collapsed,
  onNavigate,
}: {
  items: NavItem[];
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const t = useTranslations("nav");
  const pathname = usePathname();
  // The most specific entry wins, so "Stock counts" does not light up "Inventory" as well.
  const activeHref = items
    .filter((item) => isActive(pathname, item.href))
    .reduce<string | null>((best, item) => (best === null || item.href.length > best.length ? item.href : best), null);
  const groups: { id: NavItem["group"]; label: string | null }[] = [
    { id: "main", label: null },
    { id: "settings", label: t("settings") },
  ];
  return (
    <nav aria-label={t("main")} className="flex flex-col gap-4">
      {groups.map((group) => {
        const groupItems = items.filter((i) => i.group === group.id);
        if (groupItems.length === 0) return null;
        return (
          <div key={group.id} className="flex flex-col gap-0.5">
            {group.label && !collapsed ? (
              <p className="px-2 pb-1 text-xs font-medium text-muted-foreground">{group.label}</p>
            ) : null}
            {groupItems.map((item) => {
              const Icon = ICONS[item.key];
              const active = item.href === activeHref;
              return (
                <Link
                  key={item.key}
                  href={item.href}
                  onClick={onNavigate}
                  aria-current={active ? "page" : undefined}
                  title={collapsed ? t(item.key) : undefined}
                  className={cn(
                    "relative flex min-h-11 lg:min-h-10 items-center gap-2.5 rounded-md px-2 text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    active ? "bg-accent font-medium text-foreground" : "text-muted-foreground",
                    collapsed && "justify-center px-0"
                  )}
                >
                  {active ? (
                    <span aria-hidden="true" className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-tenant" />
                  ) : null}
                  <Icon className="size-4 shrink-0" aria-hidden="true" />
                  <span className={cn(collapsed && "sr-only")}>{t(item.key)}</span>
                </Link>
              );
            })}
          </div>
        );
      })}
    </nav>
  );
}

export function AppShell(props: ShellProps) {
  const t = useTranslations("nav");
  const tShell = useTranslations("shell");
  const tCommon = useTranslations("common");
  const [collapsed, setCollapsed] = useState(props.initialCollapsed);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [copilotOpen, setCopilotOpen] = useState(false);
  const [copilotUsed, setCopilotUsed] = useState(false);

  function openCopilot() {
    setCopilotUsed(true);
    setCopilotOpen(true);
  }

  function toggleCollapsed() {
    const next = !collapsed;
    setCollapsed(next);
    document.cookie = `${SIDEBAR_COOKIE}=${next ? "collapsed" : "expanded"}; path=/; max-age=31536000; samesite=lax`;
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

      <aside
        className={cn(
          "sticky top-0 hidden h-screen shrink-0 flex-col border-r bg-sidebar transition-[width] duration-200 motion-reduce:transition-none lg:flex",
          collapsed ? "w-16" : "w-60"
        )}
      >
        <div className="border-b p-2">
          <WorkspaceSwitcher current={props.workspace} logoUrl={props.logoUrl} options={props.workspaces} collapsed={collapsed} />
        </div>
        <div className="flex-1 overflow-y-auto p-2">
          <NavList items={props.navItems} collapsed={collapsed} />
        </div>
        <div className="border-t p-2 space-y-0.5">
          <Link
            href="/help"
            className={cn(
              "flex min-h-11 lg:min-h-10 w-full items-center gap-2.5 rounded-md px-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              collapsed && "justify-center px-0"
            )}
            title={tShell("help")}
          >
            <CircleHelp className="size-4 shrink-0" aria-hidden="true" />
            {collapsed ? null : <span>{tShell("help")}</span>}
          </Link>
          <button
            type="button"
            onClick={toggleCollapsed}
            className={cn(
              "flex min-h-11 lg:min-h-10 w-full cursor-pointer items-center gap-2.5 rounded-md px-2 text-sm text-muted-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              collapsed && "justify-center px-0"
            )}
            aria-label={collapsed ? t("expand") : t("collapse")}
            aria-expanded={!collapsed}
          >
            {collapsed ? <PanelLeftOpen className="size-4" aria-hidden="true" /> : <PanelLeftClose className="size-4" aria-hidden="true" />}
            {collapsed ? null : <span>{t("collapse")}</span>}
          </button>
        </div>
      </aside>

      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="left" className="flex w-72 flex-col gap-0 p-0">
          <SheetTitle className="sr-only">{t("main")}</SheetTitle>
          <SheetDescription className="sr-only">{t("main")}</SheetDescription>
          <div className="border-b p-2 pr-14">
            <WorkspaceSwitcher current={props.workspace} logoUrl={props.logoUrl} options={props.workspaces} collapsed={false} />
          </div>
          <div className="flex-1 overflow-y-auto p-2">
            <NavList items={props.navItems} collapsed={false} onNavigate={() => setMobileOpen(false)} />
          </div>
          <div className="border-t p-2 sm:hidden">
            <Link
              href="/help"
              onClick={() => setMobileOpen(false)}
              className="flex min-h-11 w-full items-center gap-2.5 rounded-md px-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <CircleHelp className="size-4 shrink-0" aria-hidden="true" />
              <span>{tShell("help")}</span>
            </Link>
          </div>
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
            className="inline-flex size-11 lg:size-9 cursor-pointer items-center justify-center rounded-md hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring lg:hidden"
            aria-label={t("openMenu")}
          >
            <Menu className="size-4" aria-hidden="true" />
          </button>
          <div className="min-w-11 flex-1">
            <CommandPalette navItems={props.navItems} workspaces={props.workspaces} currentTenantId={props.workspace.tenantId} onAskCopilot={props.copilotEnabled ? openCopilot : null} />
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
          <Link
            href="/help"
            className="hidden size-11 lg:size-9 cursor-pointer sm:inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            aria-label={tShell("help")}
          >
            <CircleHelp className="size-5" aria-hidden="true" />
          </Link>
          <NotificationCenter nowMs={props.nowMs} />
          <UserMenu
            email={props.user.email}
            fullName={props.user.fullName}
            roleLabel={props.user.roleLabel}
            showPlatformAdmin={props.isPlatformAdmin && !props.impersonation}
          />
        </header>
        </div>
        <main id="main" className="min-w-0 flex-1 px-4 py-6 sm:px-6 lg:px-8">
          {props.children}
        </main>
        <Toaster />
        {props.copilotEnabled && copilotUsed ? (
          <CopilotDrawer
            key={`${props.workspace.tenantId}:${props.workspace.role}`}
            open={copilotOpen}
            onOpenChange={setCopilotOpen}
            canManageBilling={props.navItems.some((item) => item.key === "billing")}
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
