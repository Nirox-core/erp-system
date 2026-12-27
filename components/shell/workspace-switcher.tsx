"use client";

import { Check, ChevronsUpDown, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useTransition } from "react";

import { switchWorkspaceAction } from "@/app/(dashboard)/actions";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useActionErrorToast } from "@/components/ui/toaster";
import { cn } from "@/lib/utils";

export type WorkspaceOption = { tenantId: string; tenantName: string; role: string };

export function TenantMark({ name, logoUrl, className }: { name: string; logoUrl: string | null; className?: string }) {
  if (logoUrl) {
    return (
      // Short-lived signed URL to a private object; next/image would cache it server-side.
      // eslint-disable-next-line @next/next/no-img-element
      <img src={logoUrl} alt="" className={cn("size-7 shrink-0 rounded-md border object-contain bg-background", className)} />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-md bg-tenant text-xs font-semibold text-white dark:text-zinc-950",
        className
      )}
    >
      {name.trim().charAt(0).toUpperCase()}
    </span>
  );
}

export function WorkspaceSwitcher({
  current,
  logoUrl,
  options,
  collapsed,
  onOpenChange,
}: {
  current: WorkspaceOption;
  logoUrl: string | null;
  options: WorkspaceOption[];
  collapsed: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const t = useTranslations("shell");
  const tRoles = useTranslations("roles");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const reportError = useActionErrorToast();

  function switchTo(tenantId: string) {
    if (tenantId === current.tenantId) return;
    startTransition(async () => {
      const result = await switchWorkspaceAction({ tenantId });
      if (result.ok) router.refresh();
      else reportError(result);
    });
  }

  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        className={cn(
          "flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          collapsed && "justify-center px-0"
        )}
        aria-label={t("workspaceSwitcher")}
        disabled={pending}
      >
        <TenantMark name={current.tenantName} logoUrl={logoUrl} />
        {collapsed ? null : (
          <>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{pending ? t("switching") : current.tenantName}</span>
              <span className="block truncate text-xs text-muted-foreground">{tRoles(current.role as "viewer")}</span>
            </span>
            <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel>{t("workspaces")}</DropdownMenuLabel>
        {options.map((o) => (
          <DropdownMenuItem key={o.tenantId} onSelect={() => switchTo(o.tenantId)}>
            <span className="flex size-4 items-center justify-center">
              {o.tenantId === current.tenantId ? <Check aria-label={t("currentWorkspace")} /> : null}
            </span>
            <span className="min-w-0 flex-1 truncate">{o.tenantName}</span>
            <span className="text-xs text-muted-foreground">{tRoles(o.role as "viewer")}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => router.push("/onboarding?create=1")}>
          <Plus aria-hidden="true" />
          {t("createWorkspace")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
