import { createHmac } from "node:crypto";
import { type ApprovalScope, canonicalJson, ReusableScope } from "@ocw/contracts";

interface Binding {
  organizationId: string;
  userId: string;
  agentId: string;
  vaultItemId: string;
  revision: number;
  conversationId: string;
  readers: string[];
  shareId: string | null;
  taskId: string | null;
  helperId: string | null;
  parentId: string | null;
  purpose: string;
  origin: string;
  operation: string;
  account: string;
  hosts: string[];
  path: string | null;
  actionHash: string;
  policies: string[];
  tainted: boolean;
}
export function keyDigest(key: string, value: unknown) {
  return createHmac("sha256", key).update("ocw-key-use-v1\0").update(canonicalJson(value)).digest("hex");
}
export function keyBinding(key: string, b: Binding) {
  return keyDigest(key, {
    ...b,
    readers: [...b.readers].sort(),
    policies: [...b.policies].sort(),
    hosts: [...b.hosts].sort(),
  });
}
export function keyScopes(
  rules: readonly { mode: string; approverKind: string; reusableScopes: readonly string[] }[],
  task: boolean,
  tainted: boolean,
) {
  const required = rules.filter((r) => r.mode === "always");
  if (tainted || !required.length) return [];
  return ReusableScope.options.filter(
    (s) =>
      (s !== "task" || task) &&
      required.every((r) => r.approverKind === "requester" && r.reusableScopes.includes(s)),
  );
}
export function keyLifetime(scope: ApprovalScope, at: number, task: string | null, pending: string | null) {
  switch (scope) {
    case "once":
      return pending;
    case "task":
      return task;
    case "hour":
      return new Date(at + 3600_000).toISOString();
    case "always":
      return null;
  }
}
export function matchesKeyUse(
  g: {
    scope: ApprovalScope;
    binding: string;
    expiresAt: string | null;
    revokedAt: string | null;
    consumedAt: string | null;
  },
  binding: string,
  at: number,
  task: boolean,
) {
  return (
    g.binding === binding &&
    !g.revokedAt &&
    !g.consumedAt &&
    (g.scope !== "task" || task) &&
    (g.expiresAt ? Date.parse(g.expiresAt) > at : g.scope === "always")
  );
}
