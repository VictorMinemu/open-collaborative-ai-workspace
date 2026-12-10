import { describe, expect, it } from "vitest";
import {
  AddUnitMembersBody,
  AddUnitMembersRequest,
  AddUnitMembersResult,
  CreateInvitationRequest,
  Invitation,
  OrgUnit,
  UnitPersonPreview,
} from "./index";

const UNIT = "0199b1c2-d3e4-7f5a-8b9c-0d1e2f3a5e01";
const NOW = "2026-12-08T08:00:00.000Z";
const user = (n: number): string => `0199b1c2-d3e4-7f5a-8b9c-${n.toString(16).padStart(12, "0")}`;
const person = (n: number) => ({ userId: user(n), displayName: `Person ${n}`, avatarUrl: null });

const oldUnit = {
  id: UNIT,
  parentId: null,
  kind: "team",
  name: "Platform",
  path: [UNIT],
  memberCount: 4,
  leadCount: 1,
  viewerCan: ["unit.read"],
  createdAt: NOW,
  updatedAt: NOW,
};

describe("Teams list data on OrgUnit (07.22 R7, R13)", () => {
  it("an older unit without the new fields still parses", () => {
    const parsed = OrgUnit.parse(oldUnit);
    expect(parsed.viewerIsMember).toBeUndefined();
    expect(parsed.viewerIsLead).toBeUndefined();
    expect(parsed.leadPreview).toBeUndefined();
    expect(parsed.memberPreview).toBeUndefined();
  });

  it("carries the viewer's direct membership and the lead and member previews", () => {
    const parsed = OrgUnit.parse({
      ...oldUnit,
      viewerIsMember: true,
      viewerIsLead: false,
      leadPreview: [{ ...person(1), avatarUrl: "https://example.test/a.png" }],
      memberPreview: [person(2), person(3), person(4)],
    });
    expect(parsed.viewerIsMember).toBe(true);
    expect(parsed.viewerIsLead).toBe(false);
    expect(parsed.leadPreview).toHaveLength(1);
    expect(parsed.memberPreview).toHaveLength(3);
  });

  it("refuses more than 2 lead previews or more than 3 member previews", () => {
    expect(OrgUnit.safeParse({ ...oldUnit, leadPreview: [person(1), person(2), person(3)] }).success).toBe(
      false,
    );
    expect(
      OrgUnit.safeParse({ ...oldUnit, memberPreview: [person(1), person(2), person(3), person(4)] }).success,
    ).toBe(false);
  });

  it("a preview names a person by id, name and avatar only (no email)", () => {
    expect(UnitPersonPreview.safeParse(person(1)).success).toBe(true);
    expect(UnitPersonPreview.safeParse({ userId: user(1), displayName: "A" }).success).toBe(false);
    expect(UnitPersonPreview.safeParse({ ...person(1), userId: "not-an-id" }).success).toBe(false);
    expect(UnitPersonPreview.parse({ ...person(1), email: "a@example.test" })).not.toHaveProperty("email");
  });
});

describe("adding several people to a unit (07.22 R10)", () => {
  it("the single-person body keeps working, with and without a role", () => {
    expect(AddUnitMembersBody.parse({ userId: user(1) })).toEqual({ userId: user(1), role: "member" });
    expect(AddUnitMembersBody.parse({ userId: user(1), role: "lead" })).toEqual({
      userId: user(1),
      role: "lead",
    });
  });

  it("accepts a batch of 1 to 50 people, each defaulting to member", () => {
    expect(AddUnitMembersBody.parse({ members: [{ userId: user(1) }] })).toEqual({
      members: [{ userId: user(1), role: "member" }],
    });
    const fifty = Array.from({ length: 50 }, (_, i) => ({ userId: user(i + 1) }));
    expect(AddUnitMembersRequest.safeParse({ members: fifty }).success).toBe(true);
  });

  it("refuses an empty batch, 51 people and the same person twice", () => {
    expect(AddUnitMembersBody.safeParse({ members: [] }).success).toBe(false);
    const fiftyOne = Array.from({ length: 51 }, (_, i) => ({ userId: user(i + 1) }));
    expect(AddUnitMembersBody.safeParse({ members: fiftyOne }).success).toBe(false);
    expect(
      AddUnitMembersBody.safeParse({ members: [{ userId: user(1) }, { userId: user(1), role: "lead" }] })
        .success,
    ).toBe(false);
  });

  it("the batch request is strict: no stray keys beside members", () => {
    expect(AddUnitMembersRequest.safeParse({ members: [{ userId: user(1) }], userId: user(2) }).success).toBe(
      false,
    );
  });

  it("answers one result per person, with a short code on failure", () => {
    const parsed = AddUnitMembersResult.parse({
      results: [
        { userId: user(1), ok: true },
        { userId: user(2), ok: false, code: "already_member" },
      ],
    });
    expect(parsed.results).toHaveLength(2);
    expect(parsed.results[1]?.code).toBe("already_member");
    expect(
      AddUnitMembersResult.safeParse({ results: [{ userId: user(1), ok: false, code: "x".repeat(41) }] })
        .success,
    ).toBe(false);
  });
});

describe("inviting someone to a team (07.22 R11, D-14)", () => {
  it("CreateInvitationRequest parses without and with a unit", () => {
    expect(CreateInvitationRequest.parse({ email: "a@example.test" })).toEqual({
      email: "a@example.test",
      role: "developer",
    });
    expect(CreateInvitationRequest.parse({ email: "a@example.test", unitId: UNIT }).unitId).toBe(UNIT);
    expect(CreateInvitationRequest.safeParse({ email: "a@example.test", unitId: "nope" }).success).toBe(
      false,
    );
  });

  it("Invitation parses without a unit, with null and with { id, name }", () => {
    const invitation = {
      id: user(9),
      email: "a@example.test",
      role: "developer",
      status: "pending",
      expiresAt: NOW,
      link: "https://example.test/invite/x",
      inviterId: null,
    };
    expect(Invitation.parse(invitation).unit).toBeUndefined();
    expect(Invitation.parse({ ...invitation, unit: null }).unit).toBeNull();
    expect(Invitation.parse({ ...invitation, unit: { id: UNIT, name: "Platform" } }).unit).toEqual({
      id: UNIT,
      name: "Platform",
    });
    expect(Invitation.safeParse({ ...invitation, unit: { id: UNIT } }).success).toBe(false);
  });
});
