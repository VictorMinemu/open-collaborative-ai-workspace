"use client";

import type { Invitation, OrgRole, OrgUnit } from "@ocw/contracts";
import { useEffect, useState } from "react";
import { InviteForm, InviteLinkCallout } from "@/components/settings/invite-form";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export const INVITE_COPY = {
  title: (team: string) => `Invite someone to ${team}`,
  description: (team: string) =>
    `Create a link and send it to them. When they join, they're added to ${team}.`,
  submit: "Create invite link",
} as const;

/**
 * Invite someone new straight into a team (07.22 D-14, R11, UI-SPEC § 4.6): the one invite form of Settings › Members
 * with the team's id, the role select on the inviter's ceiling (Standard first), and the link to share once created.
 * The API decides the role and whether the inviter may still staff the team.
 */
export function InviteDialog({
  unit,
  roles,
  open,
  onOpenChange,
}: {
  unit: OrgUnit;
  /** The inviter's role ceiling (`INVITABLE_ROLES`), never empty here. */
  roles: OrgRole[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [created, setCreated] = useState<Invitation | null>(null);
  useEffect(() => {
    if (open) setCreated(null);
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="invite-dialog" className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="break-words">{INVITE_COPY.title(unit.name)}</DialogTitle>
          <DialogDescription>{INVITE_COPY.description(unit.name)}</DialogDescription>
        </DialogHeader>
        <InviteDialogBody unit={unit} roles={roles} created={created} onCreated={setCreated} />
      </DialogContent>
    </Dialog>
  );
}

/** The form and, after creating, the copyable link (rendered on its own in unit tests). */
export function InviteDialogBody({
  unit,
  roles,
  created = null,
  onCreated,
}: {
  unit: Pick<OrgUnit, "id">;
  roles: OrgRole[];
  created?: Invitation | null;
  onCreated?: (invitation: Invitation) => void;
}) {
  return (
    <div>
      <InviteForm
        roles={roles}
        unitId={unit.id}
        defaultRole="standard"
        submitLabel={INVITE_COPY.submit}
        layout="stacked"
        {...(onCreated ? { onCreated } : {})}
      />
      {created ? <InviteLinkCallout invitation={created} /> : null}
    </div>
  );
}
