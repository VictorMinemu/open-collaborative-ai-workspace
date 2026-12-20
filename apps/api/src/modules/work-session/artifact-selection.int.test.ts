import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, type SessionArtifactPublishRequest } from "@ocw/contracts";
import { workSessions } from "@ocw/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { artifactFixture } from "../../testing-artifacts";
import { resolveArtifactSelection } from "./artifact-selection";
import { resolveHostFileSelection } from "./host-files";

let f: Awaited<ReturnType<typeof artifactFixture>>;
beforeAll(async () => {
  f = await artifactFixture();
}, 180_000);
afterAll(async () => {
  await f?.close();
});
afterEach(async () => {
  expect(await f.effects()).toEqual({ transfers: 0, commands: 0 });
  expect(f.peer.pending("session.artifact.publish").length).toBe(0);
  expect(f.peer.frames.some((frame) => frame.type === "session.files.query")).toBe(false);
});

const resolve = (request: unknown, actor = f.actor(), sessionId: string = f.sessionId) =>
  resolveArtifactSelection(f.deps, actor, sessionId, request);
const refused = async (request: unknown, actor = f.actor(), sessionId: string = f.sessionId) => {
  expect((await resolve(request, actor, sessionId)) === null).toBe(true);
  expect(f.peer.frames.some((frame) => frame.type === "session.files.query")).toBe(false);
};

it("does not accept a preview-only member's live selection as publication authority", async () => {
  const chosen = (await f.select(f.preview))[1]!;
  const actor = f.actor(f.preview);
  const pending = resolveHostFileSelection(f.deps, actor, f.sessionId, chosen.request.selection);
  expect((await f.answer(pending, [chosen.file])) !== null).toBe(true);
  await refused(chosen.request, actor);
}, 30_000);

it("binds the chosen sibling, publisher, signed device, checkout and explicit readers", async () => {
  const [other, chosen] = await f.select();
  const request: SessionArtifactPublishRequest = chosen!.request;
  const result = await f.answer(resolve(request), [chosen!.file]);
  expect(!!result).toBe(true);
  expect(result?.selection.path === chosen!.file.path).toBe(true);
  expect(result?.selection.identity === chosen!.file.identity).toBe(true);
  expect(result?.selection.path === other!.file.path).toBe(false);
  expect(result?.operationId === request.operationId).toBe(true);
  expect(result?.actorId === f.owner.userId && result.actorId !== f.host.userId).toBe(true);
  expect(result?.organizationId === f.group.organizationId).toBe(true);
  expect(result?.deviceId === f.group.deviceId && result.projectId === f.group.projectId).toBe(true);
  expect(result?.sessionId === f.sessionId && result.checkoutGeneration === f.checkoutGeneration).toBe(true);
  expect(result?.source.checkout.kind === "commit" && result.source.checkout.baseSha === "a".repeat(40)).toBe(
    true,
  );
  expect(result?.recipientIds.length).toBe(2);
  expect(request.recipientIds.every((id) => result?.recipientIds.includes(id))).toBe(true);
}, 30_000);

it("refuses prompt text, loose paths, duplicate IDs and handles for another actor, lease, session or tenant", async () => {
  const { file, request } = (await f.select())[0]!;
  const borrowed = (await f.select(f.collaborator))[0]!;
  for (const value of [
    { body: file.path },
    { ...request, path: file.path },
    { ...request, selection: { ...request.selection, path: file.path } },
    { ...request, selection: { ...request.selection, handle: file.path } },
    { ...request, selection: { ...request.selection, checkoutGeneration: randomUUID() } },
    { ...request, selection: borrowed.request.selection },
    { ...request, recipientIds: [f.preview.userId, f.preview.userId.toUpperCase()] },
    { ...request, recipientIds: [] },
    { ...request, operationId: undefined },
    { ...request, actorId: f.host.userId },
    ...[f.group.inactive, f.group.denied, f.group.outsider].map((person) => ({
      ...request,
      recipientIds: [f.collaborator.userId, person.userId],
    })),
  ])
    await refused(value);
  await refused(request, f.actor(), randomUUID());
  await refused(request, { organizationId: f.group.foreignOrg, userId: f.group.outsider.userId });
  await refused(borrowed.request, f.actor(f.collaborator));
  expect(
    (await resolveArtifactSelection(
      f.deps,
      { organizationId: f.group.organizationId, userId: null },
      f.sessionId,
      request,
    )) === null,
  ).toBe(true);
}, 30_000);

it("intersects every publisher prerequisite before sending an exact lookup, even for the owner", async () => {
  const { request } = (await f.select())[0]!;
  for (const permission of [
    G.VIEW,
    G.PROMPT,
    G.FILES_VIEW,
    G.FILES_REQUEST,
    G.FILES_SHARE,
    "attachment.upload",
  ]) {
    const denial = await f.admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: f.owner.userId,
      permission,
      effect: "deny",
    });
    expect(denial.status).toBe(200);
    try {
      await refused(request);
    } finally {
      await f.revoke(String(denial.body?.id));
    }
  }
}, 30_000);

it("rechecks the publisher and every recipient after a paused host response", async () => {
  for (const [userId, permission] of [
    [f.owner.userId, G.FILES_SHARE],
    [f.preview.userId, G.FILES_VIEW],
  ] as const) {
    const { file, request } = (await f.select())[1]!;
    let deny: string | undefined;
    try {
      const result = await f.answer(resolve(request), [file], async () => {
        const rule = await f.admin.request("POST", "/api/v1/permission-rules", {
          subjectKind: "user",
          subjectId: userId,
          permission,
          effect: "deny",
        });
        expect(rule.status).toBe(200);
        deny = String(rule.body?.id);
      });
      expect(result === null).toBe(true);
      await refused(request);
    } finally {
      if (deny) await f.revoke(deny);
    }
  }
}, 30_000);

it("rejects a branch or working tree substitution during validation", async () => {
  const update = (patch: { branch?: string | null; worktree?: boolean }) =>
    f.deps.core.db.withTenant({ organizationId: f.group.organizationId, userId: null }, async (tx) => {
      await tx.update(workSessions).set(patch).where(eq(workSessions.id, f.sessionId));
    });
  for (const patch of [{ branch: "other" }, { worktree: true }]) {
    const { file, request } = (await f.select())[1]!;
    try {
      expect((await f.answer(resolve(request), [file], () => update(patch))) === null).toBe(true);
    } finally {
      await update({ branch: null, worktree: false });
    }
  }
}, 30_000);

it("drops a held reply on replacement and refuses the previous handle even with the same checkout UUID", async () => {
  const { file, request } = (await f.select())[1]!;
  expect((await f.answer(resolve(request), [file], () => f.reconnect())) === null).toBe(true);
  await refused(request);
  const fresh = (await f.select())[0]!;
  expect((await f.answer(resolve(fresh.request), [fresh.file])) !== null).toBe(true);
}, 30_000);

it("fails closed when the host is offline and after a reader loses the named grant", async () => {
  const { request } = (await f.select())[0]!;
  await f.offline();
  try {
    await refused(request);
  } finally {
    await f.reconnect();
  }
  const fresh = (await f.select())[0]!;
  await f.revoke(f.previewRules.get(G.FILES_VIEW)!);
  try {
    await refused(fresh.request);
  } finally {
    await f.grant(f.preview.userId, [G.FILES_VIEW]);
  }
}, 30_000);
