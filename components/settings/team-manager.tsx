"use client";

import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { ErrorForm, useFormErrors, type FormErrors } from "@/components/forms/use-form-errors";
import { inviteSchema } from "@/lib/tenant/workspace-schemas";
import {
  changeMemberRoleAction,
  inviteMemberAction,
  removeMemberAction,
  revokeInvitationAction,
} from "@/app/(dashboard)/settings/team/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { ActionResult } from "@/lib/db/errors";
import { TENANT_ROLES, type MembershipRole } from "@/types";

export type MemberView = {
  membershipId: string;
  email: string;
  fullName: string | null;
  role: MembershipRole;
  joinedLabel: string;
  isSelf: boolean;
};
export type InvitationRowView = { id: string; email: string; role: MembershipRole; expiresLabel: string };

export function TeamManager({
  members,
  invitations,
  canManage,
}: {
  members: MemberView[];
  invitations: InvitationRowView[];
  canManage: boolean;
}) {
  const t = useTranslations("team");
  const tRoles = useTranslations("roles");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const [error, setError] = useState<string | null>(null);
  const inviteFields = useFormErrors({ groupKey: "team-invite" });
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<MemberView | null>(null);
  const [, startTransition] = useTransition();

  function run(key: string, action: () => Promise<ActionResult>, success?: string, form?: FormErrors) {
    setBusy(key);
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const result = await action();
      setBusy(null);
      if (result.ok) {
        form?.saved();
        if (success) setNotice(success);
      } else {
        setError(form ? form.report(result) : message(result));
      }
    });
  }

  function onInvite(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const input = { email: String(data.get("email") ?? ""), role: String(data.get("role") ?? "viewer") as MembershipRole };
    if (!inviteFields.validate(inviteSchema, input)) return;
    run(
      "invite",
      async () => {
        const result = await inviteMemberAction(input);
        if (result.ok) form.reset();
        return result;
      },
      t("invited"),
      inviteFields
    );
  }

  return (
    <div className="space-y-6">
      <div aria-live="polite" className="space-y-2">
        {error ? <Alert variant="destructive">{error}</Alert> : null}
        {notice ? <Alert variant="success">{notice}</Alert> : null}
      </div>

      {canManage ? (
        <ErrorForm form={inviteFields} onSubmit={onInvite} noValidate className="grid gap-3 rounded-md border p-4 sm:grid-cols-[1fr_12rem_auto] sm:items-start">
          <div className="space-y-1.5">
            <Label htmlFor="invite-email">{t("email")}</Label>
            <Input id="invite-email" name="email" type="email" inputMode="email" autoComplete="off" required maxLength={254} className="min-h-11" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invite-role">{t("role")}</Label>
            <NativeSelect id="invite-role" name="role" defaultValue="viewer" className="min-h-11">
              {TENANT_ROLES.map((r) => (
                <option key={r} value={r}>
                  {tRoles(r)}
                </option>
              ))}
            </NativeSelect>
          </div>
          <Button type="submit" className="min-h-11 cursor-pointer sm:mt-5" disabled={busy !== null}>
            {busy === "invite" ? t("inviting") : t("invite")}
          </Button>
        </ErrorForm>
      ) : (
        <p className="text-sm text-muted-foreground">{t("readOnly")}</p>
      )}

      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("member")}</TableHead>
              <TableHead>{t("role")}</TableHead>
              <TableHead className="hidden sm:table-cell">{t("joined")}</TableHead>
              {canManage ? <TableHead className="text-right">{t("actions")}</TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {members.map((m) => (
              <TableRow key={m.membershipId}>
                <TableCell className="max-w-[14rem]">
                  <p className="truncate text-sm">{m.fullName ?? m.email}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {m.email}
                    {m.isSelf ? ` · ${t("you")}` : ""}
                  </p>
                </TableCell>
                <TableCell>
                  {canManage && !m.isSelf ? (
                    <NativeSelect
                      aria-label={`${t("changeRole")}: ${m.email}`}
                      value={m.role}
                      disabled={busy !== null}
                      className="min-h-11 min-w-[11rem]"
                      onChange={(e) => {
                        const role = e.target.value as MembershipRole;
                        run(`role-${m.membershipId}`, () => changeMemberRoleAction({ membershipId: m.membershipId, role }), tCommon("saved"));
                      }}
                    >
                      {TENANT_ROLES.map((r) => (
                        <option key={r} value={r}>
                          {tRoles(r)}
                        </option>
                      ))}
                    </NativeSelect>
                  ) : (
                    <span className="whitespace-nowrap text-sm" title={m.isSelf && canManage ? t("selfNote") : undefined}>
                      {tRoles(m.role)}
                    </span>
                  )}
                </TableCell>
                <TableCell className="hidden whitespace-nowrap text-sm text-muted-foreground tabular-nums sm:table-cell">
                  {m.joinedLabel}
                </TableCell>
                {canManage ? (
                  <TableCell className="text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      className="min-h-11 cursor-pointer text-destructive"
                      disabled={busy !== null}
                      onClick={() => setConfirm(m)}
                    >
                      {m.isSelf ? t("leave") : t("remove")}
                    </Button>
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {canManage ? (
        <section aria-labelledby="pending-title" className="space-y-2">
          <h2 id="pending-title" className="text-sm font-semibold">
            {t("pending")}
          </h2>
          {invitations.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("noPending")}</p>
          ) : (
            <ul className="divide-y rounded-md border">
              {invitations.map((inv) => (
                <li key={inv.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm">{inv.email}</p>
                    <p className="text-xs text-muted-foreground">
                      {tRoles(inv.role)} · {t("expires")} <span className="tabular-nums">{inv.expiresLabel}</span>
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 cursor-pointer"
                    disabled={busy !== null}
                    onClick={() => run(`revoke-${inv.id}`, () => revokeInvitationAction({ id: inv.id }))}
                  >
                    {t("revoke")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      <Dialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <DialogContent className="space-y-4 p-5">
          <DialogTitle className="text-base font-semibold">{confirm?.isSelf ? t("leave") : t("remove")}</DialogTitle>
          <DialogDescription className="text-sm text-muted-foreground">
            {t("removeConfirm", { email: confirm?.email ?? "" })}
          </DialogDescription>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setConfirm(null)}>
              {tCommon("cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11 cursor-pointer"
              onClick={() => {
                const target = confirm;
                setConfirm(null);
                if (target) run(`remove-${target.membershipId}`, () => removeMemberAction({ membershipId: target.membershipId }));
              }}
            >
              {confirm?.isSelf ? t("leave") : t("remove")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
