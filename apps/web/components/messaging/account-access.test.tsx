import { expect, it } from "vitest";
import { changeAccess, validAccess } from "./account-access";
import { account, first, second } from "./fixtures";

const people = [
  { id: first, name: "Manager", manage: true, assign: true, read: false, reply: false },
  { id: second, name: "Dispatcher", manage: false, assign: true, read: false, reply: false },
];
it("refuses loss of every operator, stale members, and an ineligible grant", () => {
  const acl = changeAccess(account.acl, second, "dispatcher", true);
  expect(validAccess(acl, people)).toBe(true);
  expect(validAccess(acl, people.slice(0, 1))).toBe(false);
  expect(validAccess(changeAccess(acl, first, "operator", false), people)).toBe(false);
  expect(validAccess(changeAccess(acl, second, "operator", true), people)).toBe(false);
  expect(validAccess(changeAccess(acl, second, "inbox", true), people)).toBe(false);
  expect(account.acl).toHaveLength(1);
});
