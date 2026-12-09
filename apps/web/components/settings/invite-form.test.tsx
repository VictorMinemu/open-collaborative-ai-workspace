import type { Invitation, OrgRole } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InviteForm, InviteLinkCallout, inviteBody, inviteDefaultRole } from "./invite-form";

/**
 * The one invite form (07.22 D-14): Settings › Members and the Teams page's Invite dialog render the same email field,
 * role select (the inviter's ceiling from `INVITABLE_ROLES`) and link callout. The Teams dialog adds the team's id to
 * the request; the API decides the role and the team. Pure rendering in node.
 */

const UNIT = "01a11635-d6e7-7c87-9f17-0000000000c3";

function withQuery(node: ReactNode) {
  const qc = new QueryClient();
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const LEAD_ROLES: OrgRole[] = ["standard", "developer"];

describe("inviteDefaultRole", () => {
  it("keeps Settings › Members on Developer when the ceiling offers it", () => {
    expect(inviteDefaultRole(LEAD_ROLES)).toBe("developer");
    expect(inviteDefaultRole(["standard", "developer", "lead", "admin"])).toBe("developer");
  });

  it("uses the preferred role when offered (the Teams dialog asks for Standard)", () => {
    expect(inviteDefaultRole(LEAD_ROLES, "standard")).toBe("standard");
    expect(inviteDefaultRole(["developer"], "standard")).toBe("developer");
  });

  it("falls back to the first offered role", () => {
    expect(inviteDefaultRole(["standard"])).toBe("standard");
    expect(inviteDefaultRole(["lead", "admin"], "standard")).toBe("lead");
  });
});

describe("inviteBody", () => {
  it("sends the team only when the form is for a team", () => {
    expect(inviteBody("ana@acme.test", "standard")).toEqual({ email: "ana@acme.test", role: "standard" });
    expect(inviteBody("ana@acme.test", "standard")).not.toHaveProperty("unitId");
    expect(inviteBody("ana@acme.test", "standard", UNIT)).toEqual({
      email: "ana@acme.test",
      role: "standard",
      unitId: UNIT,
    });
  });
});

describe("InviteForm", () => {
  it("shows the email field, the role select on Developer and Invite", () => {
    const html = withQuery(<InviteForm roles={LEAD_ROLES} />);
    expect(html).toContain('data-testid="invite-member-form"');
    expect(html).toContain('id="invite-email"');
    expect(html).toContain('placeholder="teammate@company.com"');
    expect(html).toContain('data-testid="invite-role"');
    expect(html).toContain('aria-label="Role"');
    expect(html).toContain("Developer");
    expect(html).toContain("Invite");
    expect(html).not.toContain("Create invite link");
  });

  it("opens on Standard when asked and takes the Teams dialog's label", () => {
    const html = withQuery(
      <InviteForm roles={LEAD_ROLES} defaultRole="standard" unitId={UNIT} submitLabel="Create invite link" />,
    );
    expect(html).toContain("Standard User");
    expect(html).not.toContain(">Developer<");
    expect(html).toContain("Create invite link");
  });
});

describe("InviteLinkCallout", () => {
  const invitation: Invitation = {
    id: "01a11635-d6e7-7c87-9f17-0000000000d4",
    email: "ana@acme.test",
    role: "standard",
    status: "pending",
    expiresAt: new Date(Date.now() + 3 * 86_400_000 + 60_000).toISOString(),
    link: "https://ocw.acme.test/join/abc123",
    inviterId: null,
  };

  it("shows who to share it with, the read-only link, Copy and when it expires", () => {
    const html = renderToStaticMarkup(<InviteLinkCallout invitation={invitation} />);
    expect(html).toContain('data-testid="invite-link-callout"');
    expect(html).toContain("Share this link with");
    expect(html).toContain("ana@acme.test");
    expect(html).toMatch(/<input[^>]*readOnly=""|<input[^>]*readonly=""/);
    expect(html).toContain('data-testid="invite-link"');
    expect(html).toContain('value="https://ocw.acme.test/join/abc123"');
    expect(html).toContain('data-testid="copy-invite-link"');
    expect(html).toContain("Copy");
    expect(html).toContain("Expires in 3 days.");
  });
});
