import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import * as api from "./index";

it("distinguishes only co-visible labels and keeps display details out of consent", () => {
  const member = (name: string) => ({
    name,
    id: randomUUID(),
    detail: "Developer · joined Dec 1, 2026",
    privateStamp: "unpublished",
  });
  const first = member("Morgan"),
    second = member("  ＭＯＲＧＡＮ  "),
    other = member("Nico");
  const visible = api.reviewChoices([first, second, other], (row) => row.detail);
  expect(visible.map((row) => row.id)).toEqual([first.id, second.id, other.id]);
  expect(visible[0]?.detail).toContain("Developer");
  expect(new Set(visible.slice(0, 2).map((row) => row.detail)).size).toBe(2);
  expect(visible[2]).toEqual({ id: other.id, name: other.name });
  expect(JSON.stringify(visible)).not.toContain("unpublished");
  expect(api.reviewChoices([second], (row) => row.detail)).toEqual([{ id: second.id, name: second.name }]);
  const options = api.FileShareChoices.parse({ people: visible, teams: [], channels: [] });
  expect(options.people).toEqual(visible);
  expect(
    api.TransferChoices.parse({ people: visible, agents: [], excerpts: [], references: [] }).people,
  ).toEqual(visible);
  expect(api.ReviewIdentity.safeParse(visible[0]).success).toBe(false);
  expect(api.FileShareSubject.safeParse({ kind: "person", id: first.id, detail: "untrusted" }).success).toBe(
    false,
  );
  expect(
    api.TransferDestination.safeParse({ kind: "invite", userId: first.id, detail: "untrusted" }).success,
  ).toBe(false);
});

it("publishes strict shared requests without accepting organization or issuer claims", () => {
  const id = randomUUID();
  const views = [
    [
      api.RequestDelegation,
      {
        agentId: id,
        selection: { operation: "create", unitId: null },
        fields: ["name"],
        expiresAt: "2026-12-12T12:00:00Z",
      },
    ],
    [api.AdaptiveConsent, { ruleId: id, revision: 1, commitment: "f".repeat(64), acknowledged: true }],
    [api.TransferChoicesRequest, { source: { kind: "conversation", conversationId: id } }],
    [
      api.FileShareRequest,
      {
        selection: { kind: "file", ref: { root: "saved", savedFileId: id }, version: 1 },
        subject: { kind: "person", id },
        role: "viewer",
      },
    ],
    [api.PublicFilePolicyChange, { enabled: false, revision: 1 }],
    [api.PersonalExportRequest, { categories: ["files"], idempotencyKey: id }],
  ] as const;
  expect(api.RequestDelegation.safeParse({ ...views[0][1], fields: undefined }).success).toBe(false);
  for (const [schema, input] of views) {
    expect(schema.parse(input)).toEqual(input);
    for (const extra of [
      { userId: id },
      { organizationId: id },
      { principal: id },
      { url: "https://example.test" },
      { ownerUserId: id },
      { authority: true },
      { policy: 1 },
    ]) {
      expect(schema.safeParse({ ...input, ...extra }).success).toBe(false);
    }
  }
  expect(
    api.RequestDelegation.safeParse({
      agentId: "bad",
      selection: { operation: "create", unitId: null },
      expiresAt: "tomorrow",
    }).success,
  ).toBe(false);
  expect(api.ApprovalReliability.parse({ daysLeft: 0, items: [] })).toEqual({ daysLeft: 0, items: [] });
});
