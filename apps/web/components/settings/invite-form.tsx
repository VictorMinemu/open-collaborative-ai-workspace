"use client";

import { CreateInvitationRequest, type Invitation, type OrgRole, ROLE_LABELS } from "@ocw/contracts";
import { Check, Copy, Link2, Mail, Send } from "lucide-react";
import { type FormEvent, type RefObject, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useCopy } from "@/hooks/use-copy";
import { errorMessage, isApiError } from "@/lib/api";
import { validate } from "@/lib/form";
import { useCreateInvitation } from "@/lib/queries";
import { relativeTime } from "@/lib/utils";

/**
 * The request body: `unitId` (07.22 D-14) only when the form is for a team. The API decides the role against the
 * inviter's ceiling and whether the team may be named.
 */
export function inviteBody(email: string, role: OrgRole, unitId?: string): CreateInvitationRequest {
  return unitId ? { email, role, unitId } : { email, role };
}

/**
 * The role the select opens on: the preferred one when the inviter may offer it (Developer on Settings › Members,
 * Standard from a team's Invite dialog), else the first role they may offer.
 */
export function inviteDefaultRole(roles: readonly OrgRole[], preferred: OrgRole = "developer"): OrgRole {
  return roles.includes(preferred) ? preferred : (roles[0] ?? preferred);
}

/**
 * The one invite form (ORG-04, 07.22 D-14), used by Settings › Members and a team's Invite dialog. `roles` is the
 * inviter's ceiling (`INVITABLE_ROLES`); the API re-decides every invitation.
 */
export function InviteForm({
  roles,
  inputRef,
  unitId,
  defaultRole,
  submitLabel = "Invite",
  layout = "row",
  onCreated,
}: {
  roles: OrgRole[];
  inputRef?: RefObject<HTMLInputElement | null>;
  /** The team the invitation adds the person to when they join (the Teams page). */
  unitId?: string;
  /** The role the select opens on when offered (default Developer). */
  defaultRole?: OrgRole;
  submitLabel?: string;
  /** `stacked` keeps the email field on its own line at every width (a narrow dialog). */
  layout?: "row" | "stacked";
  onCreated?: (invitation: Invitation) => void;
}) {
  const create = useCreateInvitation();
  const items = roles.map((value) => ({ value, label: ROLE_LABELS[value] }));
  const fallbackRole = inviteDefaultRole(roles, defaultRole);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<OrgRole>(fallbackRole);
  const [error, setError] = useState<string | undefined>();
  // The ceiling can shrink live (a role change): never submit a role the inviter no longer offers.
  const effectiveRole = roles.includes(role) ? role : fallbackRole;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const result = validate(CreateInvitationRequest, { email, role: effectiveRole });
    if (result.errors) {
      setError(result.errors.email ?? result.errors.role);
      return;
    }
    try {
      const inv = await create.mutateAsync(inviteBody(result.data.email, result.data.role, unitId));
      onCreated?.(inv);
      setEmail("");
      toast.success(`Invitation created for ${inv.email}`);
    } catch (err) {
      if (isApiError(err, 409)) setError("This person is already a member or has a pending invitation");
      else toast.error("Could not create the invitation", { description: errorMessage(err) });
    }
  }

  return (
    <form
      data-testid="invite-member-form"
      onSubmit={onSubmit}
      noValidate
      className={layout === "row" ? "flex flex-col gap-2 sm:flex-row sm:items-start" : "flex flex-col gap-2"}
    >
      <div className="grid flex-1 gap-1.5">
        <label htmlFor="invite-email" className="sr-only">
          Email
        </label>
        <div className="relative">
          <Mail className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={inputRef}
            id="invite-email"
            type="email"
            placeholder="teammate@company.com"
            autoComplete="off"
            className="h-10 pl-9 sm:h-9"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setError(undefined);
            }}
            aria-invalid={!!error}
            aria-describedby={error ? "invite-email-error" : undefined}
          />
        </div>
        {error ? (
          <p id="invite-email-error" role="alert" className="text-[13px] text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      <div className="flex gap-2">
        <Select items={items} value={effectiveRole} onValueChange={(v) => v && setRole(v)}>
          <SelectTrigger
            aria-label="Role"
            data-testid="invite-role"
            className={layout === "row" ? "h-10 w-44 sm:h-9" : "h-10 w-44 shrink-0 max-md:h-11 sm:h-9"}
          />
          <SelectContent>
            {items.map((r) => (
              <SelectItem key={r.value} value={r.value} data-testid="invite-role-option">
                {r.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="submit"
          disabled={create.isPending}
          className={layout === "row" ? "h-10 flex-1 sm:h-9 sm:flex-none" : "h-10 flex-1 max-md:h-11 sm:h-9"}
        >
          {create.isPending ? <Spinner /> : <Send />}
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

/** The link to share after an invitation is created: who it is for, the read-only link, Copy, and when it expires. */
export function InviteLinkCallout({ invitation }: { invitation: Invitation }) {
  const { copy, copied } = useCopy();

  async function onCopy(link: string) {
    try {
      await copy(link);
      toast.success("Invite link copied");
    } catch {
      toast.error("Could not copy. Select the link and copy it manually.");
    }
  }

  return (
    <div
      data-testid="invite-link-callout"
      className="mt-4 rounded-lg border border-primary/20 bg-brand-soft/60 p-3 animate-in fade-in-0 slide-in-from-top-1"
    >
      <div className="mb-2 flex items-center gap-2 text-sm">
        <Link2 className="size-4 text-brand-soft-foreground" />
        <span>
          Share this link with <span className="font-medium">{invitation.email}</span>
        </span>
      </div>
      <div className="flex gap-2">
        <Input
          readOnly
          value={invitation.link}
          data-testid="invite-link"
          aria-label="Invite link"
          onFocus={(e) => e.currentTarget.select()}
          className="bg-background font-mono text-xs max-md:h-11"
        />
        <Button
          variant="outline"
          onClick={() => onCopy(invitation.link)}
          data-testid="copy-invite-link"
          className="shrink-0 max-md:h-11"
        >
          {copied === invitation.link ? <Check className="text-success" /> : <Copy />}
          {copied === invitation.link ? "Copied" : "Copy"}
        </Button>
      </div>
      <p className="mt-2 text-muted-foreground text-xs">Expires {relativeTime(invitation.expiresAt)}.</p>
    </div>
  );
}
