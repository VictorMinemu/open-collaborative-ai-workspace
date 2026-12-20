import { randomUUID } from "node:crypto";
import type { MiniAppAccessView, MiniAppScope } from "@ocw/contracts";
import { expect, it } from "vitest";
import { accessChange, boundAccess, matchRecipient } from "./mini-app-share-queries";

const scope: MiniAppScope = {
  appId: randomUUID(),
  releaseId: randomUUID(),
  digest: "f".repeat(64),
  generation: 3,
};
const selected = {
  kind: "team" as const,
  id: randomUUID(),
  label: "Client team",
  cue: "Support",
  memberCount: 4,
};
const other = { ...selected, id: randomUUID(), cue: "Delivery" };
it("chooses a stable authorized recipient even when teams share a label and ignores raw input", () => {
  const targets = [selected, other];
  expect(matchRecipient(targets, other)?.cue).toBe("Delivery");
  expect(matchRecipient(targets, { kind: "team", id: selected.label })).toBeUndefined();
  expect(matchRecipient(targets, { kind: "person", id: selected.id })).toBeUndefined();
  expect(() => accessChange(scope, 8, targets, { kind: "team", id: randomUUID() }, [])).toThrow();
  const request = accessChange(scope, 8, targets, other, []);
  expect(request.action).toEqual({
    kind: "grant",
    grant: { open: true, target: { kind: "team", id: other.id }, collections: [] },
  });
  expect(JSON.stringify(request)).not.toMatch(/Delivery|Client team/);
});
it("refuses stale revision, app, destination, changed rights and preview substitution", () => {
  const targets = [selected, other];
  const rights = [{ id: randomUUID(), read: true, write: true, export: false, recipient: false }];
  const request = accessChange(scope, 8, targets, other, rights);
  const view: MiniAppAccessView = {
    audienceRevision: 8,
    preview: "7".repeat(64),
    affected: 4,
    retained: 0,
    effective: [],
    collections: [],
    grants: request.action.kind === "grant" ? [request.action.grant] : [],
  };
  const reviewed = { request, view };
  expect(boundAccess(request, reviewed)).toEqual({ ...request, preview: view.preview });
  for (const patch of [
    { ...request, audienceRevision: 9 },
    { ...request, scope: { ...scope, appId: randomUUID() } },
    accessChange(scope, 8, targets, selected, rights),
    accessChange(scope, 8, targets, other, []),
  ]) {
    expect(() => boundAccess(patch, reviewed)).toThrow();
  }
  expect(() => boundAccess(request, { request, view: { ...view, audienceRevision: 9 } })).toThrow();
  expect(() => boundAccess(request, { request, view: { ...view, grants: [] } })).toThrow();
});
