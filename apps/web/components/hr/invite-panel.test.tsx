import type { HrOnboardingView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { InvitePanelView, type InvitePanelViewProps, inviteErrorText } from "./invite-panel";

/** 07.21-12 (D-20, D-28, D-43, PD-05, PD-06): the Onboarding box on a person's page (managers). */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const LINK = `https://ocw.example.test/invite/${ID(7)}`;

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

const labelFor = (html: string, id: string) =>
  text(html.match(new RegExp(`<label[^>]*for="${id}"[^>]*>([\\s\\S]*?)</label>`))?.[1] ?? "");

const pending: HrOnboardingView = {
  personId: ID(1),
  invitation: {
    state: "pending",
    issue: null,
    invitedAt: "2027-02-01T09:00:00.000Z",
    expiresAt: "2027-02-08T09:00:00.000Z",
    link: LINK,
  },
  linked: false,
  profile: { state: "not_started", missing: ["Full legal name", "Address"] },
  canInvite: true,
  mailerAvailable: false,
};

const noop = () => {};
const render = (view: HrOnboardingView, over: Partial<InvitePanelViewProps> = {}) =>
  renderToStaticMarkup(
    <InvitePanelView
      view={view}
      timeZone="UTC"
      onInvite={noop}
      onResend={noop}
      onEmail={noop}
      busy={null}
      error={null}
      {...over}
    />,
  );

describe("InvitePanelView: states (Task 1)", () => {
  it("pending: the expiry, the link read-only with Copy link, Resend, and no Email it without SMTP", () => {
    const html = render(pending);
    const t = text(html);
    expect(t).toContain("Onboarding");
    expect(t).toContain("Invited · until 8 Feb 2027");
    const input = html.match(/<input[^>]*id="hr-invite-link"[^>]*>/)?.[0] ?? "";
    expect(input).toContain(`value="${LINK}"`);
    expect(input).toMatch(/readonly=""/i);
    expect(html).toMatch(/<label[^>]*for="hr-invite-link"[^>]*>Invitation link<\/label>/);
    expect(t).toContain("Copy link");
    expect(html).toContain('data-testid="hr-invite-copy"');
    expect(t).toContain("Resend");
    expect(t).not.toContain("Email it");
    expect(t).toContain("Not linked yet");
    expect(t).toContain("Missing: Full legal name, Address");
  });

  it("pending with SMTP: Email it", () => {
    const t = text(render({ ...pending, mailerAvailable: true }));
    expect(t).toContain("Email it");
  });

  it("buttons are 44 px on phones", () => {
    const html = render({ ...pending, mailerAvailable: true });
    expect(html).toMatch(/data-testid="hr-invite-copy"[^>]*class="[^"]*h-11/);
    expect(html).toMatch(/data-testid="hr-invite-resend"[^>]*class="[^"]*h-11/);
    expect(html).toMatch(/data-testid="hr-invite-email"[^>]*class="[^"]*h-11/);
  });

  it("accepted: linked to their account, the profile line, no link", () => {
    const html = render({
      ...pending,
      invitation: { ...pending.invitation, state: "accepted", link: null, expiresAt: null },
      linked: true,
      canInvite: false,
      profile: { state: "complete", missing: [] },
    });
    const t = text(html);
    expect(t).toContain("Accepted · linked to their account");
    expect(t).toContain("Profile Complete");
    expect(html).not.toContain("/invite/");
    expect(t).not.toContain("Copy link");
    expect(t).not.toContain("Resend");
  });

  it("unavailable (not_allowed): the reason, then Invite for whoever may invite", () => {
    const view: HrOnboardingView = {
      ...pending,
      invitation: {
        state: "unavailable",
        issue: "not_allowed",
        invitedAt: null,
        expiresAt: null,
        link: null,
      },
    };
    const t = text(render(view));
    expect(t).toContain("Not invited: the person who confirmed the hire can't send invitations.");
    expect(t).toContain("Invite");
    expect(t).not.toContain("Copy link");
    const cannot = text(render({ ...view, canInvite: false }));
    expect(cannot).toContain("Not invited: the person who confirmed the hire can't send invitations.");
    expect(cannot).not.toContain("Send invitation");
  });

  it("a pending invitation the viewer may not resend shows the link and Copy, no Resend", () => {
    const t = text(render({ ...pending, canInvite: false }));
    expect(t).toContain("Copy link");
    expect(t).not.toContain("Resend");
  });
});

describe("InvitePanelView: Invite, Resend and Email it (Task 2)", () => {
  const none: HrOnboardingView = {
    ...pending,
    invitation: { state: "none", issue: null, invitedAt: null, expiresAt: null, link: null },
  };

  it("the Invite form (Their email, Send invitation) shows for none, expired and unavailable when the viewer may invite", () => {
    const expired: HrOnboardingView = {
      ...pending,
      invitation: { ...pending.invitation, state: "expired", link: null },
    };
    const unavailable: HrOnboardingView = {
      ...none,
      invitation: { ...none.invitation, state: "unavailable", issue: "failed" },
    };
    for (const view of [none, expired, unavailable]) {
      const html = render(view);
      expect(labelFor(html, "hr-invite-email-input")).toBe("Their email");
      expect(html).toMatch(/<input[^>]*id="hr-invite-email-input"[^>]*type="email"/);
      expect(text(html)).toContain("Send invitation");
      expect(html).toMatch(
        /data-testid="hr-invite-send"[^>]*class="[^"]*h-11|class="[^"]*h-11[^"]*"[^>]*data-testid="hr-invite-send"/,
      );
    }
    expect(text(render(expired))).toContain("Resend");
    expect(text(render(expired))).toContain("Invitation expired on 8 Feb 2027");
    for (const view of [none, expired, unavailable]) {
      expect(text(render({ ...view, canInvite: false }))).not.toContain("Send invitation");
    }
  });

  it("pending: Resend and Email it, no Invite form; linked: none of them", () => {
    const t = text(render({ ...pending, mailerAvailable: true }));
    expect(t).toContain("Resend");
    expect(t).toContain("Email it");
    expect(t).not.toContain("Send invitation");
    const linked = text(
      render({
        ...none,
        linked: true,
        canInvite: false,
        profile: { state: "incomplete", missing: ["Address"] },
      }),
    );
    expect(linked).not.toContain("Send invitation");
    expect(linked).not.toContain("Resend");
    expect(linked).toContain("Linked by hand, without an invitation");
    expect(linked).toContain("Missing: Address");
  });

  it("errors render their fixed sentences in an alert", () => {
    const html = render(none, { error: inviteErrorText(new ApiRequestError(403, "not_allowed", "raw")) });
    expect(html).toMatch(/role="alert"[^>]*>You can&#x27;t send workspace invitations\. Ask an admin\.</);
    const cases: [number, string, string][] = [
      [409, "already_invited", "This person already has an invitation. Use Resend."],
      [409, "already_member", "That email already has an account here. Link it with Edit."],
      [409, "already_linked", "This person is already linked to an account."],
      [409, "inactive", "This person has left. Invitations are only for current people."],
      [409, "mailer_unavailable", "Email is not set up on this server. Copy the link instead."],
      [400, "email_required", "Type their email to send an invitation."],
      [409, "not_pending", "There is no pending invitation to email. Resend it first."],
      [409, "invitation_taken", "Another person already has the invitation for that email."],
      [502, "mail_failed", "The email could not be sent. Copy the link instead."],
      [429, "rate_limited", "Too many tries. Wait a minute and try again."],
    ];
    for (const [status, code, sentence] of cases) {
      expect(inviteErrorText(new ApiRequestError(status, code, "server words"))).toBe(sentence);
    }
    expect(inviteErrorText(new ApiRequestError(400, "bad_request", "body/email must match format"))).toBe(
      "Check the email address and try again.",
    );
  });
});
