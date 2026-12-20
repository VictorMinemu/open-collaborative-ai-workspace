import { expect, it } from "vitest";
import { keyBinding, keyLifetime, keyScopes, matchesKeyUse } from "./use-matcher";

const data = {
  organizationId: "org",
  userId: "u",
  agentId: "a",
  vaultItemId: "v",
  revision: 1,
  conversationId: "c",
  readers: ["a", "b"],
  shareId: "S",
  taskId: "task",
  helperId: "h",
  parentId: "p",
  purpose: "http",
  origin: "https://api.example.test",
  operation: "POST",
  account: "personal",
  hosts: ["api.example.test"],
  path: "/v1",
  actionHash: "x",
  policies: ["z:1"],
  tainted: false,
};
const key = "synthetic-key";
it("binds every authorization dimension and sorts exact audience ids", () => {
  const digest = keyBinding(key, data);
  expect(keyBinding(key, { ...data, readers: ["b", "a"] })).toBe(digest);
  for (const change of [
    { organizationId: "other" },
    { userId: "x" },
    { agentId: "x" },
    { vaultItemId: "other" },
    { revision: 2 },
    { conversationId: "x" },
    { readers: ["a", "c"] },
    { shareId: null },
    { taskId: "other" },
    { helperId: null },
    { parentId: "other" },
    { purpose: "mail" },
    { origin: "https://other.test" },
    { operation: "PUT" },
    { account: "unit" },
    { hosts: ["api.example.test", "other.test"] },
    { path: "/" },
    { actionHash: "y" },
    { policies: ["z:2"] },
    { tainted: true },
  ])
    expect(keyBinding(key, { ...data, ...change })).not.toBe(digest);
  expect(keyBinding("other", data)).not.toBe(digest);
});
it("ends an hour on the exact server second and one use on claim", () => {
  const now = 1_800_000_000_000;
  const grant = {
    binding: "a",
    scope: "hour" as const,
    expiresAt: keyLifetime("hour", now, null, null),
    revokedAt: null,
    consumedAt: null,
  };
  expect(matchesKeyUse(grant, "a", now + 3599000, false)).toBe(true);
  expect(matchesKeyUse(grant, "a", now + 3600000, false)).toBe(false);
  expect(matchesKeyUse({ ...grant, scope: "task" }, "a", now, false)).toBe(false);
  expect(matchesKeyUse({ ...grant, scope: "once", consumedAt: "used" }, "a", now, true)).toBe(false);
  expect(matchesKeyUse({ ...grant, scope: "always", expiresAt: null }, "b", now, true)).toBe(false);
  expect(matchesKeyUse({ ...grant, scope: "always", expiresAt: null }, "a", now + 5e9, true)).toBe(true);
  expect(matchesKeyUse({ ...grant, scope: "always", revokedAt: "now" }, "a", now, true)).toBe(false);
});
it("intersects explicit requester permissions with task and outside-content restrictions", () => {
  const rule = { mode: "always", approverKind: "requester", reusableScopes: ["task", "hour", "always"] };
  expect(keyScopes([], true, false)).toEqual([]);
  expect(keyScopes([rule], false, false)).toEqual(["hour", "always"]);
  expect(keyScopes([rule], true, true)).toEqual([]);
  expect(keyScopes([rule, { ...rule, reusableScopes: ["task"] }], true, false)).toEqual(["task"]);
  expect(keyScopes([rule, { ...rule, approverKind: "users" }], true, false)).toEqual([]);
});
