import type { MessagingAccess } from "@ocw/contracts";
import { expect, it } from "vitest";
import { groupAccounts, inboxScope } from "./visibility";

const active = { userId: "current", inbox: true, dispatcher: true };
const viewer: MessagingAccess = { manage: true, assign: true, read: true, reply: true };
it("intersects the active viewer's account grants and resolver rights before loading page details", () => {
  const grants = [
    { ...active, linkId: "both" },
    { ...active, linkId: "read", dispatcher: false },
    { ...active, linkId: "assign", inbox: false },
    { ...active, linkId: "other", userId: "different" },
  ];
  expect(inboxScope("current", viewer, grants)).toEqual({
    dispatch: ["both", "assign"],
    read: ["both", "read"],
    claim: ["both", "read"],
  });
  expect(inboxScope("current", { ...viewer, assign: false, read: false }, grants)).toEqual({
    dispatch: [],
    read: [],
    claim: [],
  });
  expect(inboxScope("current", { ...viewer, assign: false, reply: false }, grants)).toEqual({
    dispatch: [],
    read: ["both", "read"],
    claim: [],
  });
});
it("assembles one account snapshot, including empty rows, without mixing grants", () => {
  const first = { id: "a", organizationId: "org" },
    second = { id: "b", organizationId: "org" };
  const grant = { linkId: "a", organizationId: "org", userId: "current" };
  const rows = groupAccounts([
    { link: first, grant },
    { link: first, grant: { ...grant, userId: "next" } },
    { link: second, grant: null },
  ]);
  expect(rows).toEqual([
    { link: first, grants: [grant, { ...grant, userId: "next" }] },
    { link: second, grants: [] },
  ]);
  expect(() => groupAccounts([{ link: second, grant }])).toThrow();
  expect(() => groupAccounts([{ link: first, grant: { ...grant, organizationId: "other" } }])).toThrow();
});
