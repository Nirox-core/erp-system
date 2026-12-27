"use client";

import {
  BellRing,
  Boxes,
  Building2,
  ClipboardCheck,
  ClipboardList,
  ContactRound,
  CreditCard,
  FileSpreadsheet,
  FileText,
  Kanban,
  LayoutDashboard,
  ListChecks,
  Package,
  PackageCheck,
  ReceiptText,
  Scale,
  ScanBarcode,
  ScrollText,
  Settings,
  ShieldAlert,
  ShoppingBasket,
  ShoppingCart,
  Sparkles,
  Tags,
  Truck,
  Undo2,
  Unplug,
  Users,
  Warehouse,
  ChevronDown,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { cn } from "@/lib/utils";

import {
  activeHref,
  isDirectSection,
  itemIsActive,
  sectionForPath,
  type NavItem,
  type NavKey,
  type NavSection,
  type NavSectionId,
} from "./nav-config";

const ITEM_ICONS: Record<NavKey, typeof LayoutDashboard> = {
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

const SECTION_ICONS: Record<NavSectionId, typeof LayoutDashboard> = {
  dashboard: LayoutDashboard,
  catalog: Package,
  inventory: Boxes,
  sales: ShoppingCart,
  crm: ContactRound,
  shipping: Truck,
  purchasing: ClipboardList,
  reports: Scale,
  integrations: Unplug,
  settings: Settings,
};

export function SidebarNav({
  sections,
  expanded,
  compact,
  onNavigate,
  onRequestExpand,
}: {
  sections: NavSection[];
  expanded: boolean;
  compact: boolean;
  onNavigate?: () => void;
  onRequestExpand?: (sectionId: NavSectionId) => void;
}) {
  const t = useTranslations("nav");
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const search = searchParams.toString();
  const currentSection = sectionForPath(pathname);
  const [openId, setOpenId] = useState<NavSectionId | null>(currentSection);

  const top = sections.filter((section) => section.pin !== "bottom");
  const bottom = sections.filter((section) => section.pin === "bottom");
  const row = compact ? "h-8 min-h-8" : "min-h-11";

  function renderSection(section: NavSection) {
    const Icon = SECTION_ICONS[section.id];
    const marked = currentSection === section.id;
    if (isDirectSection(section)) {
      const item = section.items[0]!;
      const active = itemIsActive(pathname, search, item.href);
      return (
        <Link
          key={section.id}
          href={item.href}
          onClick={onNavigate}
          aria-current={active ? "page" : undefined}
          aria-label={t(item.key)}
          title={!expanded ? t(item.key) : undefined}
          data-nav-section={section.id}
          data-active={marked ? "true" : undefined}
          className={cn(
            "relative flex items-center gap-2.5 rounded-md px-2 text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            row,
            marked ? "bg-accent font-medium text-foreground" : "text-muted-foreground",
            !expanded && "justify-center px-0"
          )}
        >
          {marked ? <span aria-hidden="true" className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-tenant" /> : null}
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          <span className={cn(!expanded && "sr-only")}>{t(item.key)}</span>
        </Link>
      );
    }

    const open = expanded && openId === section.id;
    const current = activeHref(pathname, search, section.items);
    return (
      <div key={section.id} className="flex flex-col">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`nav-section-${section.id}`}
          aria-label={t(section.id)}
          title={!expanded ? t(section.id) : undefined}
          data-nav-section={section.id}
          data-active={marked ? "true" : undefined}
          onClick={() => {
            if (!expanded) {
              onRequestExpand?.(section.id);
              setOpenId(section.id);
              return;
            }
            setOpenId((id) => (id === section.id ? null : section.id));
          }}
          className={cn(
            "relative flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2 text-left text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            row,
            marked ? "bg-accent font-medium text-foreground" : "text-muted-foreground",
            !expanded && "justify-center px-0"
          )}
        >
          {marked ? <span aria-hidden="true" className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-tenant" /> : null}
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          <span className={cn("flex-1", !expanded && "sr-only")}>{t(section.id)}</span>
          {expanded ? <ChevronDown className={cn("size-4 shrink-0 transition-transform", open && "rotate-180")} aria-hidden="true" /> : null}
        </button>
        {open ? (
          <div id={`nav-section-${section.id}`} className="mt-0.5 flex flex-col gap-0.5 pl-2">
            {section.items.map((item) => (
              <NavLeaf
                key={item.key}
                item={item}
                active={item.href === current}
                compact={compact}
                onNavigate={onNavigate}
              />
            ))}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <nav aria-label={t("main")} className="flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-none" data-sidebar-nav>
      <div className={cn("flex flex-col gap-0.5", compact ? "p-1.5" : "p-2")}>{top.map(renderSection)}</div>
      {bottom.length > 0 ? (
        <div className={cn("mt-auto flex flex-col gap-0.5 border-t", compact ? "p-1.5" : "p-2")}>{bottom.map(renderSection)}</div>
      ) : null}
    </nav>
  );
}

function NavLeaf({
  item,
  active,
  compact,
  onNavigate,
}: {
  item: NavItem;
  active: boolean;
  compact: boolean;
  onNavigate?: () => void;
}) {
  const t = useTranslations("nav");
  const Icon = ITEM_ICONS[item.key];
  return (
    <Link
      href={item.href}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      className={cn(
        "relative flex items-center gap-2.5 rounded-md px-2 text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        compact ? "h-8 min-h-8" : "min-h-11",
        active ? "bg-accent font-medium text-foreground" : "text-muted-foreground"
      )}
    >
      {active ? <span aria-hidden="true" className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-tenant" /> : null}
      <Icon className="size-4 shrink-0" aria-hidden="true" />
      <span>{t(item.key)}</span>
    </Link>
  );
}
