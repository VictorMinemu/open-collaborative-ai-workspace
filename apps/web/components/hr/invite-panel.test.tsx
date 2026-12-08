import type { HrOnboardingView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InvitePanelView, type InvitePanelViewProps } from "./invite-panel";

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
