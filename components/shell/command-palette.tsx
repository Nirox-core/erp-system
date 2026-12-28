"use client";

import { Command } from "cmdk";
import {
  BellRing,
  Boxes,
  Building2,
  ContactRound,
  CreditCard,
  CircleHelp,
  FileSpreadsheet,
  FileText,
  Kanban,
  LayoutDashboard,
  LogOut,
  Moon,
  Package,
  ScanBarcode,
  ScrollText,
  ShieldAlert,
  Search,
  Settings,
  ShoppingCart,
  Tags,
  Truck,
  Unplug,
  Users,
  Warehouse,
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
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useTheme } from "next-themes";
import { useEffect, useState, useSyncExternalStore, useTransition } from "react";

import { signOutAction } from "@/app/(auth)/actions";
import { unsubscribeBrowserPush } from "@/lib/notifications/push-client";
import { switchWorkspaceAction } from "@/app/(dashboard)/actions";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useActionErrorToast } from "@/components/ui/toaster";

import type { NavItem, NavKey } from "./nav-config";
import type { WorkspaceOption } from "./workspace-switcher";

const ICONS: Record<NavKey, typeof LayoutDashboard> = {
  dashboard: LayoutDashboard,
  items: Package,
  products: Boxes,
  priceLists: Tags,
  stock: Warehouse,
  stockCounts: ClipboardCheck,
  orders: ShoppingCart,
  pos: ScanBarcode,
  quotations: FileSpreadsheet,
  invoices: FileText,
  b2b: Building2,
  customersAndLeads: ContactRound,
  deals: Kanban,
  shipments: Truck,
  pickLists: ListChecks,
  packing: PackageCheck,
  returns: Undo2,
  purchaseOrders: ClipboardList,
  buyingList: ShoppingBasket,
  debitNotes: ReceiptText,
  reconciliation: Scale,
  ai: Sparkles,
  integrations: Unplug,
  workspace: Settings,
  team: Users,
  billing: CreditCard,
  alerts: BellRing,
  auditLog: ScrollText,
  securityEvents: ShieldAlert,
};

const itemClass =
  "flex min-h-11 lg:min-h-10 cursor-pointer items-center gap-2 rounded-md px-2 text-sm aria-selected:bg-accent aria-selected:text-accent-foreground [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground";

const noopSubscribe = () => () => {};
/** Platform is only known on the client; the server snapshot ("Ctrl") keeps hydration stable. */
function useIsMac(): boolean {
  return useSyncExternalStore(
    noopSubscribe,
    () => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent),
    () => false
  );
}

export function CommandPalette({
  navItems,
  workspaces,
  currentTenantId,
  onAskCopilot,
}: {
  navItems: NavItem[];
  workspaces: WorkspaceOption[];
  currentTenantId: string;
  /** Null when the role has no Copilot access. */
  onAskCopilot: (() => void) | null;
}) {
  const t = useTranslations("shell");
  const tNav = useTranslations("nav");
  const tAuth = useTranslations("auth");
  const router = useRouter();
  const { resolvedTheme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const [, startTransition] = useTransition();
  const reportError = useActionErrorToast();

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  function run(fn: () => void) {
    setOpen(false);
    fn();
  }

  const isMac = useIsMac();

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex min-h-11 lg:min-h-9 w-full max-w-xs cursor-pointer items-center gap-2 rounded-md border bg-background px-3 text-sm text-muted-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        aria-label={t("commandPalette")}
        aria-keyshortcuts="Control+K Meta+K"
      >
        <Search className="size-4 shrink-0" aria-hidden="true" />
        <span className="hidden flex-1 truncate text-left md:inline">{t("searchPlaceholder")}</span>
        <kbd className="ml-auto hidden rounded border bg-muted px-1.5 font-mono text-[10px] md:inline">
          {isMac ? t("shortcutMac") : t("shortcutCtrl")}
        </kbd>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle className="sr-only">{t("commandPalette")}</DialogTitle>
          <DialogDescription className="sr-only">{t("searchPlaceholder")}</DialogDescription>
          <Command label={t("commandPalette")} className="flex flex-col">
            <div className="flex items-center gap-2 border-b px-3">
              <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <Command.Input
                autoFocus
                placeholder={t("searchPlaceholder")}
                className="h-12 w-full bg-transparent text-field text-foreground outline-none placeholder:text-muted-foreground"
              />
            </div>
            <Command.List className="max-h-80 overflow-y-auto p-2">
              <Command.Empty className="py-6 text-center text-sm text-muted-foreground">{t("commandEmpty")}</Command.Empty>
              {onAskCopilot ? (
                <Command.Group heading={t("groupAssistant")} className="text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5">
                  <Command.Item value={t("askCopilot")} className={itemClass} onSelect={() => run(onAskCopilot)}>
                    <Sparkles aria-hidden="true" />
                    <span className="text-foreground">{t("askCopilot")}</span>
                  </Command.Item>
                </Command.Group>
              ) : null}
              <Command.Group heading={t("groupNavigate")} className="text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5">
                {navItems.map((item) => {
                  const Icon = ICONS[item.key];
                  return (
                    <Command.Item key={item.key} value={tNav(item.key)} className={itemClass} onSelect={() => run(() => router.push(item.href))}>
                      <Icon aria-hidden="true" />
                      <span className="text-foreground">{tNav(item.key)}</span>
                    </Command.Item>
                  );
                })}
              </Command.Group>
              {workspaces.length > 1 ? (
                <Command.Group heading={t("groupWorkspaces")} className="text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5">
                  {workspaces
                    .filter((w) => w.tenantId !== currentTenantId)
                    .map((w) => (
                      <Command.Item
                        key={w.tenantId}
                        value={`workspace ${w.tenantName}`}
                        className={itemClass}
                        onSelect={() =>
                          run(() =>
                            startTransition(async () => {
                              const result = await switchWorkspaceAction({ tenantId: w.tenantId });
                              if (result.ok) router.refresh();
                              else reportError(result);
                            })
                          )
                        }
                      >
                        <Building2 aria-hidden="true" />
                        <span className="text-foreground">{w.tenantName}</span>
                      </Command.Item>
                    ))}
                </Command.Group>
              ) : null}
              <Command.Group heading={t("groupPreferences")} className="text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5">
                <Command.Item
                  value={t("helpGuide")}
                  className={itemClass}
                  onSelect={() => run(() => router.push("/help"))}
                >
                  <CircleHelp aria-hidden="true" />
                  <span className="text-foreground">{t("helpGuide")}</span>
                </Command.Item>
                <Command.Item
                  value={t("toggleTheme")}
                  className={itemClass}
                  onSelect={() => run(() => setTheme(resolvedTheme === "dark" ? "light" : "dark"))}
                >
                  <Moon aria-hidden="true" />
                  <span className="text-foreground">{t("toggleTheme")}</span>
                </Command.Item>
              </Command.Group>
              <Command.Group heading={t("groupAccount")} className="text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5">
                <Command.Item
                  value={tAuth("signOut")}
                  className={itemClass}
                  onSelect={() => run(() => startTransition(async () => {
              await unsubscribeBrowserPush();
              await signOutAction();
            }))}
                >
                  <LogOut aria-hidden="true" />
                  <span className="text-foreground">{tAuth("signOut")}</span>
                </Command.Item>
              </Command.Group>
            </Command.List>
          </Command>
        </DialogContent>
      </Dialog>
    </>
  );
}
