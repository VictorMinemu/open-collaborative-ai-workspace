"use client";

import type { HrInviteIssue, HrOnboardingView } from "@ocw/contracts";
import { Check, Copy, Mail, RefreshCw } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage, isApiError } from "@/lib/api";
import { instantDateLabel } from "@/lib/hr-format";
import { useEmailInvite, useInvitePerson, usePersonOnboarding } from "@/lib/hr-onboarding-queries";
import { cn } from "@/lib/utils";
import { HrEmptyLine, HrSection, TOUCH } from "./hr-section";

/**
 * 07.21-12 (D-20, D-22, D-28, D-43, PD-05, PD-06, PD-14): the Onboarding box on a person's page (HR managers): where the
 * invitation stands, whether an account is linked and the profile's completeness. With a pending invitation the link is
 * shown read-only with Copy link (the Clipboard API, else the text is selected for a manual copy) and, when the server
 * can send email, Email it. Invite and Resend only for a viewer who may invite (`canInvite`, decided by the API). The
 * link is shown here only, never sent to a chat.
 */

/** Why no invitation exists, as the managers read it (D-43, PD-03). */
export const INVITE_ISSUE_LINE: Record<HrInviteIssue, string> = {
  not_allowed: "the person who confirmed the hire can't send invitations.",
  already_member: "that email already has an account here. Link it with Edit.",
  account_exists: "that email already has an account. Link it with Edit.",
  failed: "the invitation could not be created. Invite them again.",
};

/** The API's refusals of Invite, Resend and Email it, as fixed sentences (never the server's own words). */
const INVITE_ERROR: Record<string, string> = {
  not_allowed: "You can't send workspace invitations. Ask an admin.",
  already_invited: "This person already has an invitation. Use Resend.",
  already_member: "That email already has an account here. Link it with Edit.",
  already_linked: "This person is already linked to an account.",
  inactive: "This person has left. Invitations are only for current people.",
  mailer_unavailable: "Email is not set up on this server. Copy the link instead.",
  email_required: "Type their email to send an invitation.",
  not_pending: "There is no pending invitation to email. Resend it first.",
  invitation_taken: "Another person already has the invitation for that email.",
  mail_failed: "The email could not be sent. Copy the link instead.",
};

export function inviteErrorText(err: unknown): string {
  if (!isApiError(err)) return "Something went wrong. Try again.";
  if (err.status === 429) return "Too many tries. Wait a minute and try again.";
  const fixed = INVITE_ERROR[err.code];
  if (fixed) return fixed;
  if (err.status === 400) return "Check the email address and try again.";
  return errorMessage(err);
}

/** The invitation line: "Invited · until 8 Feb 2027", "Accepted · linked to their account", … */
export function invitationLine(view: HrOnboardingView, timeZone?: string): string {
  const inv = view.invitation;
  const day = (iso: string | null) => (iso ? instantDateLabel(iso, timeZone) : "");
  switch (inv.state) {
    case "pending":
      return inv.expiresAt ? `Invited · until ${day(inv.expiresAt)}` : "Invited";
    case "expired":
      return inv.expiresAt ? `Invitation expired on ${day(inv.expiresAt)}` : "Invitation expired";
    case "accepted":
      return view.linked
        ? "Accepted · linked to their account"
        : "Accepted · not linked yet. Link their account with Edit.";
    case "unavailable":
      return `Not invited: ${inv.issue ? INVITE_ISSUE_LINE[inv.issue] : "no invitation could be sent."}`;
    default:
      return view.linked ? "Linked by hand, without an invitation" : "Not invited";
  }
}

/** The profile line from the API's state and missing labels (the browser never decides completeness). */
export function profileLine(profile: HrOnboardingView["profile"]): string {
  switch (profile.state) {
    case "complete":
      return "Profile: Complete";
    case "incomplete":
      return `Profile: Missing: ${profile.missing.join(", ")}`;
    case "not_started":
      return profile.missing.length > 0
        ? `Profile: Missing: ${profile.missing.join(", ")}`
        : "Profile: Not started";
    default:
      return "Profile: No fields set up";
  }
}

export type InviteBusy = "invite" | "resend" | "email" | null;

export interface InvitePanelViewProps {
  view: HrOnboardingView;
  /** The organization's HR zone for the expiry day (default: the browser's). */
  timeZone?: string;
  onInvite: (email: string) => void;
  onResend: () => void;
  onEmail: () => void;
  busy: InviteBusy;
  /** The last action's refusal, as a fixed sentence. */
  error: string | null;
}

function Line({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <div className="grid gap-0.5 sm:grid-cols-[10rem_1fr] sm:gap-3">
      <dt className="text-muted-foreground text-sm">{label}</dt>
      <dd className="break-words text-sm" data-testid={testId}>
        {children}
      </dd>
    </div>
  );
}

/** The link, read-only, with Copy link ("Copied" for a moment; a failed copy selects the text instead). */
function CopyLink({ link }: { link: string }) {
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      input.current?.focus();
      input.current?.select();
      toast.message("Press Ctrl+C (or ⌘C) to copy the selected link.");
    }
  };
  return (
    <div className="grid gap-2">
      <Label htmlFor="hr-invite-link">Invitation link</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          ref={input}
          id="hr-invite-link"
          readOnly
          value={link}
          onFocus={(e) => e.currentTarget.select()}
          className={cn(TOUCH, "font-mono text-xs")}
          data-testid="hr-invite-link"
        />
        <Button
          type="button"
          variant="outline"
          className={cn(TOUCH, "shrink-0")}
          onClick={() => void copy()}
          data-testid="hr-invite-copy"
        >
          {copied ? <Check /> : <Copy />}
          {copied ? "Copied" : "Copy link"}
        </Button>
      </div>
      <p className="text-[13px] text-muted-foreground">
        Anyone with this link can create this person's account. Send it to them only.
      </p>
    </div>
  );
}

/** Invite with an email ("Their email", "Send invitation"). */
function InviteForm({ busy, onInvite }: { busy: InviteBusy; onInvite: (email: string) => void }) {
  const [email, setEmail] = useState("");
  return (
    <form
      noValidate
      className="grid gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        onInvite(email.trim());
      }}
      data-testid="hr-invite-form"
    >
      <Label htmlFor="hr-invite-email-input">Their email</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id="hr-invite-email-input"
          type="email"
          autoComplete="off"
          inputMode="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className={TOUCH}
        />
        <Button
          type="submit"
          className={cn(TOUCH, "shrink-0")}
          disabled={busy !== null || email.trim() === ""}
          data-testid="hr-invite-send"
        >
          {busy === "invite" ? <Spinner /> : <Mail />}
          Send invitation
        </Button>
      </div>
      <p className="text-[13px] text-muted-foreground">
        They get a standard workspace account. You copy or email the link next.
      </p>
    </form>
  );
}

export function InvitePanelView({
  view,
  timeZone,
  onInvite,
  onResend,
  onEmail,
  busy,
  error,
}: InvitePanelViewProps) {
  const state = view.invitation.state;
  const showInvite =
    view.canInvite && !view.linked && (state === "none" || state === "unavailable" || state === "expired");
  const showResend = view.canInvite && !view.linked && (state === "pending" || state === "expired");
  const link = state === "pending" ? view.invitation.link : null;
  return (
    <HrSection
      title="Onboarding"
      description="The invitation, the account and the profile. Only HR managers see this."
      testId="hr-onboarding"
    >
      <div className="grid gap-5">
        <dl className="grid gap-3">
          <Line label="Invitation" testId="hr-onboarding-invitation">
            {invitationLine(view, timeZone)}
          </Line>
          <Line label="Account" testId="hr-onboarding-account">
            {view.linked ? "Linked" : "Not linked yet"}
          </Line>
          <Line label="Profile" testId="hr-onboarding-profile">
            {profileLine(view.profile).replace(/^Profile: /, "")}
          </Line>
        </dl>
        {link ? <CopyLink link={link} /> : null}
        {showResend || (link && view.mailerAvailable) ? (
          <div className="flex flex-col gap-2 sm:flex-row">
            {link && view.mailerAvailable ? (
              <Button
                type="button"
                className={TOUCH}
                disabled={busy !== null}
                onClick={onEmail}
                data-testid="hr-invite-email"
              >
                {busy === "email" ? <Spinner /> : <Mail />}
                Email it
              </Button>
            ) : null}
            {showResend ? (
              <Button
                type="button"
                variant="outline"
                className={TOUCH}
                disabled={busy !== null}
                onClick={onResend}
                data-testid="hr-invite-resend"
              >
                {busy === "resend" ? <Spinner /> : <RefreshCw />}
                Resend
              </Button>
            ) : null}
          </div>
        ) : null}
        {showInvite ? (
          <div className="grid gap-2 border-t pt-4">
            <h3 className="font-medium text-sm">
              {state === "expired" ? "Invite a different email" : "Invite"}
            </h3>
            <InviteForm busy={busy} onInvite={onInvite} />
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="text-[13px] text-destructive" data-testid="hr-invite-error">
            {error}
          </p>
        ) : null}
      </div>
    </HrSection>
  );
}

/** The container: one person's onboarding, Invite / Resend / Email it through the API. */
export function InvitePanel({ personId, timeZone }: { personId: string; timeZone?: string }) {
  const onboarding = usePersonOnboarding(personId);
  const invite = useInvitePerson(personId);
  const email = useEmailInvite(personId);
  const [busy, setBusy] = useState<InviteBusy>(null);
  const [error, setError] = useState<string | null>(null);

  if (onboarding.isPending) return <Skeleton className="h-40 rounded-2xl" />;
  if (onboarding.isError) {
    return (
      <HrSection title="Onboarding" testId="hr-onboarding">
        <HrEmptyLine>Couldn't load the onboarding. Reload the page to try again.</HrEmptyLine>
      </HrSection>
    );
  }
  const fail = (err: unknown) => {
    setError(inviteErrorText(err));
  };
  const run = (kind: Exclude<InviteBusy, null>, body: { email?: string }) => {
    setBusy(kind);
    setError(null);
    invite.mutate(body, {
      onSuccess: () => toast.success(kind === "resend" ? "Invitation sent again" : "Invitation created"),
      onError: fail,
      onSettled: () => setBusy(null),
    });
  };
  return (
    <InvitePanelView
      view={onboarding.data}
      timeZone={timeZone}
      busy={busy}
      error={error}
      onInvite={(address) => run("invite", { email: address })}
      onResend={() => run("resend", {})}
      onEmail={() => {
        setBusy("email");
        setError(null);
        email.mutate(undefined, {
          onSuccess: () => toast.success("Invitation emailed"),
          onError: fail,
          onSettled: () => setBusy(null),
        });
      }}
    />
  );
}
