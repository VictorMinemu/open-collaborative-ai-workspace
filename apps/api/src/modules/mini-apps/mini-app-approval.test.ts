import { randomUUID } from "node:crypto";
import { inspectionExample, type MiniAppImpact } from "@ocw/contracts";
import { expect, it } from "vitest";
import { actionHash } from "../approval";
import type { ReviewRow } from "./impact";
import { appHash } from "./mini-app-version";
import { miniAppHashInput } from "./release-hash";

function record(): ReviewRow {
  const impact: MiniAppImpact = {
    kind: "migration",
    affected: 12,
    retained: 9,
    rejected: 0,
    changes: [],
    reversible: true,
  };
  return {
    organizationId: randomUUID(),
    appId: randomUUID(),
    id: randomUUID(),
    approvalId: randomUUID(),
    versionId: randomUUID(),
    requestedBy: randomUUID(),
    baseReleaseId: randomUUID(),
    kind: "migration",
    status: "pending",
    request: { kind: "release", transforms: [] },
    impact,
    dataRevision: 4,
    audienceRevision: 7,
    policyHash: appHash("policy", []),
    planHash: appHash("plan", []),
    reviewers: [randomUUID()],
    bindings: {
      abi: 1,
      source: "source",
      target: "target",
      beforeSchema: "old",
      schema: "new",
      beforeBindings: "bindings",
      sources: "next",
      base: { digest: "old", generation: 1 },
      steps: [],
      inverse: [],
      active: true,
      manifest: inspectionExample.manifest,
    },
    createdAt: "2026-12-13T12:00:00Z",
    expiresAt: "2026-12-14T12:00:00Z",
  };
}
it("binds every independent authorization and revision atom to the stored action", () => {
  const row = record();
  const commitment = appHash("roster", [row.reviewers]);
  const hash = (diff: Partial<ReviewRow>, review = commitment) =>
    actionHash("mini_app.migration", miniAppHashInput({ ...row, ...diff }, review));
  const expected = hash({});
  expect(expected).toMatch(/^[a-f0-9]{64}$/);
  expect(hash({}, appHash("other", []))).not.toBe(expected);
  const bindings = row.bindings as Record<string, unknown>;
  for (const key of Object.keys(bindings))
    expect(hash({ bindings: { ...bindings, [key]: null } })).not.toBe(expected);
  for (const key of [
    "organizationId",
    "appId",
    "id",
    "versionId",
    "approvalId",
    "requestedBy",
    "baseReleaseId",
  ] as const)
    expect(hash({ [key]: randomUUID() })).not.toBe(expected);
  for (const diff of [
    { reviewers: [randomUUID()] },
    { dataRevision: 5 },
    { audienceRevision: 8 },
    { expiresAt: "2026-12-14T12:00:01Z" },
    { policyHash: "a".repeat(64) },
    { planHash: "b".repeat(64) },
    { request: { kind: "recovery" } },
    { kind: "recovery" as const },
  ])
    expect(hash(diff)).not.toBe(expected);
  for (const key of ["affected", "rejected", "retained"])
    expect(hash({ impact: { ...(row.impact as MiniAppImpact), [key]: 100 } })).not.toBe(expected);
  expect(hash({ bindings: Object.fromEntries(Object.entries(bindings).reverse()) })).toBe(expected);
});
